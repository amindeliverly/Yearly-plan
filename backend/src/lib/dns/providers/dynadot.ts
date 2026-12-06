import { createHash } from "node:crypto";
import { logger } from "../../logger.js";
import { providerInfo } from "../catalog.js";
import type { DnsCredentials, DnsProvider, DnsRecord, DnsRecordType, DnsZone, NewDnsRecord, VerifyResult } from "../types.js";
import { DnsProviderError } from "../types.js";
import { fullName, http, kindForStatus, normName, relativeName, unquoteTxt, withDnsLock, zoneCandidates } from "../util.js";

/**
 * Dynadot (API3 JSON, https://www.dynadot.com/domain/api-commands): GET
 * api.dynadot.com/api3.json?key=…&command=…. A registrar: the zone is the registered
 * domain. The key works only from IPs on its allow list (Tools › API; ~10 minutes to apply).
 *
 * One request at a time per key on regular accounts (more at once is refused with
 * "system_busy", and repeated bursts can get the key blocked for a while). So every call
 * holds a Redis lock on the key (shared by the API and the workers) and a busy answer is
 * retried after a pause.
 *
 * The domain's records are written whole by set_dns2: apex records as main_record*, the
 * rest as subdomain* / sub_record*, the MX distance in *recordx, one TTL for the domain.
 *   create → set_dns2 with only the new record and add_dns_to_current_setting=1 (keeps the
 *            others), sent with the domain's current TTL (or none) so no other record changes. The
 *            re-read checks every old record is still there; if Dynadot dropped them anyway,
 *            the full old list plus the new record is written back.
 *   delete → set_dns2 with the full list minus that one record, refused when any record
 *            can't be read back in full (forwarding/stealth rows, an MX without distance).
 * Both run under withDnsLock("dynadot:<zone>"). Records have no ids, so one is named
 * "TYPE|full.name|content" (TXT unquoted).
 *
 * A domain on other nameservers is never written (set_dns2 would move it to Dynadot DNS);
 * a parked domain is (it then serves Dynadot DNS with the new record instead of the
 * parking page). Forwarding / stealth domains are refused.
 */

const BASE = "https://api.dynadot.com/api3.json";
const MAX_TTL = 86_400;
const MAX_MAIN = 20;
const MAX_SUB = 100;
const LISTED = new Set<string>(["A", "AAAA", "CNAME", "MX", "TXT", "NS", "SRV", "CAA"]);
const WRITABLE = new Set<string>(["A", "AAAA", "CNAME", "MX", "TXT"]);
/** types whose get_dns row holds everything set_dns2 needs to write it back unchanged */
const REBUILDABLE = new Set<string>(["A", "AAAA", "CNAME", "MX", "TXT"]);

/** One row of get_dns, as read. `sub` is null for the apex. */
interface DdRow {
  sub: string | null;
  type: string;
  value: string;
  /** MX distance (set_dns2's *recordx) */
  extra?: string;
}

const str = (v: unknown): string => (v === undefined || v === null ? "" : typeof v === "string" ? v : typeof v === "number" ? String(v) : "");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** The first value under one of `keys`: own keys first, then depth-first (answers vary by command). */
function scan(obj: unknown, keys: string[]): unknown {
  if (Array.isArray(obj)) {
    for (const v of obj) {
      const f = scan(v, keys);
      if (f !== undefined) return f;
    }
    return undefined;
  }
  if (obj && typeof obj === "object") {
    const o = obj as Record<string, unknown>;
    for (const k of keys) if (k in o) return o[k];
    for (const v of Object.values(o)) {
      const f = scan(v, keys);
      if (f !== undefined) return f;
    }
  }
  return undefined;
}

/** A list in either JSON form: [..] or {Inner: [..]} / {Inner: {..}}. */
function asList(v: unknown, inner: string): Array<Record<string, unknown>> {
  const list = Array.isArray(v) ? v : v && typeof v === "object" ? (v as Record<string, unknown>)[inner] : undefined;
  if (Array.isArray(list)) return list.filter((x): x is Record<string, unknown> => !!x && typeof x === "object");
  return list && typeof list === "object" ? [list as Record<string, unknown>] : [];
}

function normContent(type: string, v: string): string {
  if (type === "TXT") return unquoteTxt(v);
  if (type === "CNAME" || type === "MX" || type === "NS") return normName(v);
  return v.trim();
}

function syntheticId(type: string, name: string, content: string): string {
  return `${type}|${name}|${content}`;
}

function parseSyntheticId(id: string): { type: string; name: string; content: string } | null {
  const a = id.indexOf("|");
  const b = a < 0 ? -1 : id.indexOf("|", a + 1);
  if (a <= 0 || b < 0) return null;
  const type = id.slice(0, a).toUpperCase();
  return { type, name: normName(id.slice(a + 1, b)), content: normContent(type, id.slice(b + 1)) };
}

function clampTtl(ttl: number | undefined, min: number): number {
  const t = typeof ttl === "number" && Number.isFinite(ttl) ? Math.round(ttl) : 3600;
  return Math.min(MAX_TTL, Math.max(min, t));
}

function errorKind(text: string): DnsProviderError["kind"] {
  if (/system_busy|busy|too many|rate limit/i.test(text)) return "rate_limited";
  if (/invalid key|api key|key (is )?(invalid|not valid|expired|disabled)|\bip\b|allow ?list|white ?list|not authori[sz]ed|not allowed|permission/i.test(text)) return "auth";
  if (/not found|could ?n[o']t find|cannot find|not (in|under) (your|this) account|not belong|invalid domain|no such domain/i.test(text)) return "not_found";
  return "other";
}

const isDynadotNs = (n: string) => /\.(dyna-ns\.net|dynadot\.com)$/.test(n);

/** How the domain is served, from its NameServerSettings.Type. */
function modeOf(type: string): "dns" | "parking" | "custom_ns" | "forwarding" | "unknown" {
  if (/dynadot dns|^dns$/i.test(type)) return "dns";
  if (/park/i.test(type)) return "parking";
  if (/name ?servers?|custom/i.test(type)) return "custom_ns";
  if (/forward|stealth|email|hosting/i.test(type)) return "forwarding";
  return "unknown";
}

export class DynadotProvider implements DnsProvider {
  /** pause before retrying a "system_busy" answer (doubled on the next try); tests set 0 */
  static busyRetryMs = 2_000;

  readonly kind = "dynadot" as const;
  private readonly key: string;
  /** names the key without containing it */
  private readonly keyLock: string;

  constructor(private readonly creds: DnsCredentials) {
    this.key = (creds.apiKey ?? "").trim();
    this.keyLock = `dynadot:key:${createHash("sha256").update(this.key).digest("hex").slice(0, 16)}`;
  }

  async verify(): Promise<VerifyResult> {
    try {
      const data = await this.call("account_info");
      const user = str(scan(data, ["Username", "UserName"]));
      const email = str(scan(data, ["Email"]));
      return { ok: true, identity: user || email || undefined };
    } catch (e) {
      return { ok: false, error: this.clean((e as Error).message ?? String(e)) };
    }
  }

  async findZone(domain: string): Promise<DnsZone | null> {
    for (const cand of zoneCandidates(domain)) {
      let data: Record<string, unknown>;
      try {
        data = await this.call("domain_info", { domain: cand });
      } catch (e) {
        if (!(e instanceof DnsProviderError) || e.kind === "auth" || e.kind === "rate_limited" || e.kind === "unavailable") throw e;
        continue; // not this account's domain (or not a registrable name): try the next one up
      }
      const settings = scan(data, ["NameServerSettings"]);
      const mode = modeOf(str(scan(settings, ["Type"])));
      const ns = asList(scan(settings, ["NameServers"]), "NameServer")
        .map((x) => normName(str(x.ServerName ?? x.Name)))
        .filter(Boolean);
      let status: DnsZone["status"] = "unknown";
      if (mode === "dns" || mode === "parking") status = "active";
      else if (mode === "custom_ns") status = ns.length && ns.every(isDynadotNs) ? "active" : "external_ns";
      return { id: cand, name: cand, status, nameServers: ns };
    }
    return null;
  }

  async listRecords(zone: DnsZone, filter?: { type?: DnsRecordType; name?: string }): Promise<DnsRecord[]> {
    const name = filter?.name ? normName(filter.name) : undefined;
    const cur = await this.readDns(zone);
    return cur.rows
      .map((r) => this.toRecord(zone, r, cur.ttl))
      .filter((r): r is DnsRecord => r !== null)
      .filter((r) => (!filter?.type || r.type === filter.type) && (!name || r.name === name));
  }

  async createRecord(zone: DnsZone, record: NewDnsRecord): Promise<string> {
    const type = record.type;
    if (!WRITABLE.has(type)) throw new DnsProviderError(`Dynadot: adding ${type} records is not supported here`, "not_supported");
    const name = normName(record.name);
    const rel = relativeName(name, zone.name);
    const content = type === "TXT" ? unquoteTxt(record.content) : record.content.trim();
    if (!content) throw new DnsProviderError("Dynadot: the record has no content", "invalid");
    const id = syntheticId(type, name, normContent(type, content));
    const row: DdRow = { sub: rel === "@" ? null : rel, type, value: content };
    if (type === "MX") row.extra = String(record.priority ?? 10);

    return withDnsLock(`dynadot:${zone.name}`, async () => {
      const cur = await this.readDns(zone);
      this.assertWritable(zone, cur.mode, true);
      if (cur.rows.some((r) => this.idOf(zone, r) === id)) return id;
      // One TTL per domain: resend the current one so no other record changes. When the
      // answer showed none, send ours only if there is no other record it could change.
      const ttl = cur.ttl ?? (cur.rows.length ? null : String(clampTtl(record.ttl, providerInfo("dynadot").minTtl)));
      const p: Record<string, string> = { domain: zone.name, add_dns_to_current_setting: "1" };
      if (ttl) p.ttl = ttl;
      if (row.sub === null) {
        p.main_record_type0 = type.toLowerCase();
        p.main_record0 = content;
        if (row.extra !== undefined) p.main_recordx0 = row.extra;
      } else {
        p.subdomain0 = row.sub;
        p.sub_record_type0 = type.toLowerCase();
        p.sub_record0 = content;
        if (row.extra !== undefined) p.sub_recordx0 = row.extra;
      }
      await this.call("set_dns2", p, true);

      const after = await this.readDns(zone);
      if (this.missing(zone, cur.rows, after.rows).length) {
        // Dynadot replaced the list despite add_dns_to_current_setting: write the old list back with the new record
        logger.warn({ zone: zone.name }, "Dynadot dropped other records on an add; writing the full list back");
        if (!cur.complete) {
          throw new DnsProviderError(`Dynadot removed other records of ${zone.name} and some can't be restored automatically; check the domain in Dynadot now`, "other");
        }
        await this.writeAll(zone, [...cur.rows, row], ttl);
        const again = await this.readDns(zone);
        if (this.missing(zone, [...cur.rows, row], again.rows).length) {
          throw new DnsProviderError(`Dynadot: the records of ${zone.name} could not be restored in full; check the domain in Dynadot now`, "other");
        }
        return id;
      }
      if (!after.rows.some((r) => this.idOf(zone, r) === id)) {
        throw new DnsProviderError(`Dynadot accepted the ${type} record on ${name} but it is not there on re-read`, "other");
      }
      return id;
    });
  }

  async deleteRecord(zone: DnsZone, recordId: string): Promise<void> {
    const target = parseSyntheticId(recordId);
    if (!target) throw new DnsProviderError("Dynadot: not a record id from this adapter", "invalid");
    const id = syntheticId(target.type, target.name, target.content);

    await withDnsLock(`dynadot:${zone.name}`, async () => {
      const cur = await this.readDns(zone);
      // identical copies are the same DNS record, so all of them go
      const keep = cur.rows.filter((r) => this.idOf(zone, r) !== id);
      if (keep.length === cur.rows.length) throw new DnsProviderError(`Dynadot: the ${target.type} record on ${target.name} is not there`, "not_found");
      this.assertWritable(zone, cur.mode, false);
      if (!cur.complete) {
        throw new DnsProviderError(
          `Dynadot: ${zone.name} has records ALMS can't write back unchanged (forwarding, or no MX distance), so it won't rewrite the list; remove the record in Dynadot`,
          "not_supported",
        );
      }
      await this.writeAll(zone, keep, cur.ttl);
      const after = await this.readDns(zone);
      if (after.rows.some((r) => this.idOf(zone, r) === id)) {
        throw new DnsProviderError(`Dynadot still lists the ${target.type} record on ${target.name} after removing it`, "other");
      }
      const lost = this.missing(zone, keep, after.rows);
      if (lost.length) {
        throw new DnsProviderError(`Dynadot: ${lost.length} other record(s) of ${zone.name} are gone after the change; check the domain in Dynadot now`, "other");
      }
    });
  }

  // ── internals ───────────────────────────────────────────────────────────

  /** One Dynadot call, holding the key's lock. Throws DnsProviderError; never puts the key in a message. */
  private async call(command: string, params: Record<string, string> = {}, write = false): Promise<Record<string, unknown>> {
    if (!this.key) throw new DnsProviderError("Dynadot: the API key is required", "auth");
    return withDnsLock(
      this.keyLock,
      async () => {
        for (let attempt = 1; ; attempt++) {
          const q = new URLSearchParams({ key: this.key, command, ...params });
          const res = await http(`${BASE}?${q.toString()}`, { timeoutMs: 40_000 });
          if (/system_busy/i.test(res.text)) {
            if (attempt >= 3) throw new DnsProviderError("Dynadot is busy (one request at a time per key); try again shortly", "rate_limited");
            await sleep(DynadotProvider.busyRetryMs * attempt);
            continue;
          }
          if (res.status === 429) throw new DnsProviderError("Dynadot rate limit hit; try again shortly", "rate_limited", 429);
          if (res.status !== 200) throw new DnsProviderError(`Dynadot ${command} failed (HTTP ${res.status})`, kindForStatus(res.status), res.status);
          const data = res.data && typeof res.data === "object" ? (res.data as Record<string, unknown>) : null;
          if (!data) throw new DnsProviderError(`Dynadot ${command}: the answer was not JSON`, "other");
          this.assertSuccess(command, data, write);
          return data;
        }
      },
      120_000,
    );
  }

  private assertSuccess(command: string, data: Record<string, unknown>, write: boolean): void {
    const code = scan(data, ["ResponseCode", "SuccessCode"]);
    const status = scan(data, ["Status"]);
    const error = scan(data, ["Error"]);
    const ok = code !== undefined ? str(code) === "0" : typeof status === "string" ? /^success$/i.test(status) : null;
    if (ok === true) return;
    if (ok === null && error === undefined) {
      // a read in an unfamiliar shape is still usable; a write must be confirmed
      if (!write) return;
      throw new DnsProviderError(`Dynadot ${command}: unfamiliar answer, so the change can't be confirmed`, "other");
    }
    const text = str(error) || str(status) || "unknown error";
    let msg = `Dynadot ${command}: ${text}`;
    const kind = errorKind(text);
    if (kind === "auth") msg += ". Check the key and that our server's IP is on its allow list (Dynadot › Tools › API).";
    throw new DnsProviderError(this.clean(msg), kind);
  }

  private async readDns(zone: DnsZone): Promise<{ mode: ReturnType<typeof modeOf>; ttl: string | null; rows: DdRow[]; complete: boolean }> {
    const data = await this.call("get_dns", { domain: zone.name });
    const settings = scan(data, ["NameServerSettings"]) ?? data;
    const mode = modeOf(str(scan(settings, ["Type"])));
    const ttl = str(scan(settings, ["TTL", "Ttl"])) || null;
    const rows: DdRow[] = [];
    let complete = true;
    const read = (x: Record<string, unknown>, sub: string | null) => {
      const type = str(x.RecordType ?? x.Type).toUpperCase();
      const value = str(x.Value ?? x.RecordValue);
      const extra = str(x.Distance ?? x.Value2 ?? x.RecordValue2 ?? x.MxDistance ?? x.Recordx);
      if (!type) {
        complete = false;
        return;
      }
      if (!REBUILDABLE.has(type) || !value || (type === "MX" && !/^\d+$/.test(extra))) complete = false;
      const row: DdRow = { sub, type, value };
      if (extra) row.extra = extra;
      rows.push(row);
    };
    for (const x of asList(scan(settings, ["MainDomains"]), "MainDomain")) read(x, null);
    for (const x of asList(scan(settings, ["SubDomains"]), "SubDomain")) {
      const sub = normName(str(x.Subhost ?? x.SubHost ?? x.Subdomain));
      if (!sub) complete = false;
      else read(x, sub);
    }
    return { mode, ttl, rows, complete };
  }

  /** set_dns2 that REPLACES the domain's list: only called with a list read in full. */
  private async writeAll(zone: DnsZone, rows: DdRow[], ttl: string | null): Promise<void> {
    const mains = rows.filter((r) => r.sub === null);
    const subs = rows.filter((r) => r.sub !== null);
    if (mains.length > MAX_MAIN || subs.length > MAX_SUB) {
      throw new DnsProviderError(`Dynadot: ${zone.name} has more records than set_dns2 takes (${MAX_MAIN} apex, ${MAX_SUB} sub-domain); change it in Dynadot`, "not_supported");
    }
    const p: Record<string, string> = { domain: zone.name };
    if (ttl) p.ttl = ttl;
    mains.forEach((r, i) => {
      p[`main_record_type${i}`] = r.type.toLowerCase();
      p[`main_record${i}`] = r.value;
      if (r.extra) p[`main_recordx${i}`] = r.extra;
    });
    subs.forEach((r, i) => {
      p[`subdomain${i}`] = r.sub ?? "";
      p[`sub_record_type${i}`] = r.type.toLowerCase();
      p[`sub_record${i}`] = r.value;
      if (r.extra) p[`sub_recordx${i}`] = r.extra;
    });
    await this.call("set_dns2", p, true);
  }

  private assertWritable(zone: DnsZone, mode: ReturnType<typeof modeOf>, adding: boolean): void {
    if (mode === "dns") return;
    if (mode === "parking" && adding) return;
    const why =
      mode === "custom_ns"
        ? "uses other nameservers (a write would move it to Dynadot DNS)"
        : mode === "forwarding"
          ? "is set to forwarding (a write would replace it with Dynadot DNS)"
          : mode === "parking"
            ? "is parked and has no records"
            : "is set up in a way ALMS can't read";
    throw new DnsProviderError(`Dynadot: ${zone.name} ${why}; switch it to Dynadot DNS in Dynadot first`, "invalid");
  }

  private rowName(zone: DnsZone, r: DdRow): string {
    return r.sub === null ? normName(zone.name) : fullName(r.sub, zone.name);
  }

  private idOf(zone: DnsZone, r: DdRow): string {
    return syntheticId(r.type, this.rowName(zone, r), normContent(r.type, r.value));
  }

  /** Rows of `expected` not in `actual`. */
  private missing(zone: DnsZone, expected: DdRow[], actual: DdRow[]): DdRow[] {
    const have = new Set(actual.map((r) => this.idOf(zone, r)));
    return expected.filter((r) => !have.has(this.idOf(zone, r)));
  }

  private toRecord(zone: DnsZone, r: DdRow, ttl: string | null): DnsRecord | null {
    if (!LISTED.has(r.type)) return null;
    const out: DnsRecord = { id: this.idOf(zone, r), type: r.type as DnsRecordType, name: this.rowName(zone, r), content: normContent(r.type, r.value) };
    const t = Number(ttl);
    if (ttl && Number.isFinite(t) && t > 0) out.ttl = t;
    if (r.type === "MX" && r.extra && /^\d+$/.test(r.extra)) out.priority = Number(r.extra);
    return out;
  }

  /** Never let the key into a message, whatever the API echoed. */
  private clean(msg: string): string {
    return this.key.length >= 4 ? msg.split(this.key).join("***").slice(0, 400) : msg.slice(0, 400);
  }
}
