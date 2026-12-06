import { providerInfo } from "../catalog.js";
import type { DnsCredentials, DnsProvider, DnsRecord, DnsRecordType, DnsZone, NewDnsRecord, VerifyResult } from "../types.js";
import { DnsProviderError } from "../types.js";
import { fullName, http, kindForStatus, normName, relativeName, unquoteTxt, withDnsLock, zoneCandidates, type HttpResult } from "../util.js";

/**
 * Spaceship (REST API v1, https://docs.spaceship.dev/). A registrar: the zone is the
 * registered domain. Auth headers X-API-Key + X-API-Secret; the key needs the domains
 * read and DNS records read/write scopes.
 *
 * Records have no ids, so one is named "TYPE|full.name|content" (TXT unquoted). Writes are
 * bulk calls on /dns/records/{domain}: PUT {force, items} saves the items, DELETE [items]
 * removes exactly the items named. The docs don't promise that a PUT leaves other values
 * of the same name+type alone (and force=true overwrites conflicting records), so create
 * reads first and PUTs every existing custom value of that name+type with the new one,
 * refuses a CNAME next to other records itself, and re-reads to confirm nothing else
 * moved, all under withDnsLock("spaceship:<zone>"). Records Spaceship's own products add
 * (group "product") are never re-sent.
 *
 * Errors: 401 bad key, 403 missing scope, 404 not this account's domain, 422 invalid
 * body, 429 rate limited (Spaceship limits each endpoint per key over a few-minute window).
 */

const BASE = "https://spaceship.dev/api/v1";
const MAX_TTL = 86_400;
const PAGE = 500;
const LISTED = new Set<string>(["A", "AAAA", "CNAME", "MX", "TXT", "NS", "SRV", "CAA"]);
const WRITABLE = new Set<string>(["A", "AAAA", "CNAME", "MX", "TXT", "NS"]);
/** the field that holds each writable type's value */
const VALUE_FIELD: Record<string, string> = { A: "address", AAAA: "address", CNAME: "cname", MX: "exchange", TXT: "value", NS: "nameserver" };

interface SpRecord {
  type?: string;
  name?: string;
  ttl?: number;
  group?: { type?: string };
  [field: string]: unknown;
}

interface SpDomain {
  name?: string;
  lifecycleStatus?: string;
  nameservers?: { provider?: string; hosts?: string[] };
}

interface SpError {
  detail?: string;
  message?: string;
  title?: string;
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

const str = (v: unknown): string => (v === undefined || v === null ? "" : String(v));

/** A listed item without the fields only Spaceship sets (group), ready to send back. */
function writable(r: SpRecord, dropTtl = false): SpRecord {
  const { group: _group, ...rest } = r;
  if (dropTtl) delete rest.ttl;
  return rest;
}

const isCustom = (r: SpRecord): boolean => !r.group?.type || r.group.type === "custom";

export class SpaceshipProvider implements DnsProvider {
  readonly kind = "spaceship" as const;
  private readonly key: string;
  private readonly secret: string;

  constructor(private readonly creds: DnsCredentials) {
    this.key = (creds.apiKey ?? "").trim();
    this.secret = (creds.apiSecret ?? "").trim();
  }

  async verify(): Promise<VerifyResult> {
    try {
      // the cheapest authenticated read; the API names no account owner
      const res = await this.req("GET", "/domains?take=1&skip=0");
      if (res.status === 200) return { ok: true };
      return { ok: false, error: this.fail(res, "key check").message };
    } catch (e) {
      return { ok: false, error: this.clean((e as Error).message ?? String(e)) };
    }
  }

  async findZone(domain: string): Promise<DnsZone | null> {
    for (const cand of zoneCandidates(domain)) {
      const res = await this.req<SpDomain>("GET", `/domains/${encodeURIComponent(cand)}`);
      if (res.status === 200) return this.toZone(cand, res.data);
      // not a domain of this account (or not a registrable name): try the next one up
      if (res.status === 400 || res.status === 404 || res.status === 422) continue;
      throw this.fail(res, `lookup of ${cand}`);
    }
    return null;
  }

  async listRecords(zone: DnsZone, filter?: { type?: DnsRecordType; name?: string }): Promise<DnsRecord[]> {
    const name = filter?.name ? normName(filter.name) : undefined;
    return (await this.readRaw(zone))
      .map((r) => this.toRecord(zone, r))
      .filter((r): r is DnsRecord => r !== null)
      .filter((r) => (!filter?.type || r.type === filter.type) && (!name || r.name === name));
  }

  async createRecord(zone: DnsZone, record: NewDnsRecord): Promise<string> {
    const type = record.type;
    const field = VALUE_FIELD[type];
    if (!WRITABLE.has(type) || !field) throw new DnsProviderError(`Spaceship: adding ${type} records is not supported here`, "not_supported");
    const name = normName(record.name);
    const rel = relativeName(name, zone.name);
    const content = type === "TXT" ? unquoteTxt(record.content) : record.content.trim();
    if (!content) throw new DnsProviderError("Spaceship: the record has no content", "invalid");
    const id = syntheticId(type, name, normContent(type, content));
    const item: SpRecord = { type, name: rel, ttl: clampTtl(record.ttl, providerInfo("spaceship").minTtl), [field]: content };
    if (type === "MX") item.preference = record.priority ?? 10;

    return withDnsLock(`spaceship:${zone.name}`, async () => {
      const before = await this.readRaw(zone);
      const atName = before.filter((r) => this.nameOf(zone, r) === name);
      if (atName.some((r) => this.toRecord(zone, r)?.id === id)) return id;
      // force=true would overwrite a conflicting record: refuse the conflict here instead
      if (type === "CNAME" && atName.length) {
        throw new DnsProviderError(`Spaceship: ${name} already has records; a CNAME can't sit beside them`, "invalid");
      }
      if (type !== "CNAME" && atName.some((r) => str(r.type).toUpperCase() === "CNAME")) {
        throw new DnsProviderError(`Spaceship: ${name} is a CNAME; DNS allows no other record beside it`, "invalid");
      }
      const sameSet = atName.filter((r) => str(r.type).toUpperCase() === type && isCustom(r)).map((r) => writable(r));
      const res = await this.req("PUT", `/dns/records/${encodeURIComponent(zone.name)}`, { force: true, items: [...sameSet, item] });
      if (res.status < 200 || res.status > 204) throw this.fail(res, `adding the ${type} record on ${name}`);

      const after = await this.readRaw(zone);
      if (!after.some((r) => this.toRecord(zone, r)?.id === id)) {
        throw new DnsProviderError(`Spaceship accepted the ${type} record on ${name} but it is not there on re-read`, "other");
      }
      this.assertKept(zone, before, after);
      return id;
    });
  }

  async deleteRecord(zone: DnsZone, recordId: string): Promise<void> {
    const target = parseSyntheticId(recordId);
    if (!target) throw new DnsProviderError("Spaceship: not a record id from this adapter", "invalid");
    const id = syntheticId(target.type, target.name, target.content);

    await withDnsLock(`spaceship:${zone.name}`, async () => {
      const before = await this.readRaw(zone);
      const matches = before.filter((r) => this.toRecord(zone, r)?.id === id);
      if (!matches.length) throw new DnsProviderError(`Spaceship: the ${target.type} record on ${target.name} is not there`, "not_found");
      // DELETE removes exactly the items named (matched on type, name and value)
      const res = await this.req("DELETE", `/dns/records/${encodeURIComponent(zone.name)}`, matches.map((r) => writable(r, true)));
      if (res.status < 200 || res.status > 204) throw this.fail(res, `removing the ${target.type} record on ${target.name}`);

      const after = await this.readRaw(zone);
      if (after.some((r) => this.toRecord(zone, r)?.id === id)) {
        throw new DnsProviderError(`Spaceship still lists the ${target.type} record on ${target.name} after removing it`, "other");
      }
      this.assertKept(
        zone,
        before.filter((r) => !matches.includes(r)),
        after,
      );
    });
  }

  // ── internals ───────────────────────────────────────────────────────────

  private async req<T = unknown>(method: string, path: string, json?: unknown): Promise<HttpResult<T>> {
    if (!this.key || !this.secret) throw new DnsProviderError("Spaceship: the API key and the API secret are both required", "auth");
    return http<T>(`${BASE}${path}`, { method, json, headers: { "X-API-Key": this.key, "X-API-Secret": this.secret } });
  }

  private async readRaw(zone: DnsZone): Promise<SpRecord[]> {
    const out: SpRecord[] = [];
    // paged by take/skip (take ≤ 500); the page cap only guards against a looping answer
    for (let page = 0, skip = 0; page < 40; page++) {
      const res = await this.req<{ items?: SpRecord[]; total?: number }>("GET", `/dns/records/${encodeURIComponent(zone.name)}?take=${PAGE}&skip=${skip}`);
      if (res.status !== 200) throw this.fail(res, "record read");
      const items = Array.isArray(res.data?.items) ? res.data.items : [];
      out.push(...items);
      skip += items.length;
      const total = Number(res.data?.total);
      if (items.length < PAGE || (Number.isFinite(total) && skip >= total)) break;
    }
    return out;
  }

  /** Every record that was there before (other than the one removed) must still be there. */
  private assertKept(zone: DnsZone, expected: SpRecord[], actual: SpRecord[]): void {
    const key = (r: SpRecord) => `${str(r.type).toUpperCase()}|${this.nameOf(zone, r)}|${this.contentOf(r)}`;
    const have = new Set(actual.map(key));
    const lost = expected.filter((r) => !have.has(key(r)));
    if (lost.length) {
      throw new DnsProviderError(`Spaceship: ${lost.length} other record(s) of ${zone.name} are gone after the change; check the domain in Spaceship`, "other");
    }
  }

  private toZone(name: string, d: SpDomain): DnsZone {
    const ns = (Array.isArray(d?.nameservers?.hosts) ? d.nameservers.hosts : []).map((n) => normName(String(n))).filter(Boolean);
    const provider = str(d?.nameservers?.provider).toLowerCase();
    let status: DnsZone["status"] = "unknown";
    // "basic" = Spaceship's own nameservers (launch1/launch2.spaceship.net)
    if (provider === "basic") status = "active";
    else if (ns.length) status = ns.every((n) => n.endsWith(".spaceship.net")) ? "active" : "external_ns";
    return { id: name, name, status, nameServers: ns };
  }

  private nameOf(zone: DnsZone, r: SpRecord): string {
    const host = str(r.name) || "@";
    if (str(r.type).toUpperCase() === "SRV" && r.service && r.protocol) {
      return fullName([str(r.service), str(r.protocol), host === "@" ? "" : host].filter(Boolean).join("."), zone.name);
    }
    return fullName(host, zone.name);
  }

  private contentOf(r: SpRecord): string {
    const type = str(r.type).toUpperCase();
    const field = VALUE_FIELD[type];
    if (field) return normContent(type, str(r[field]));
    if (type === "CAA") return `${str(r.flag)} ${str(r.tag)} "${str(r.value)}"`;
    if (type === "SRV") return `${str(r.weight)} ${str(r.port)} ${normName(str(r.target))}`;
    return str(r.value);
  }

  private toRecord(zone: DnsZone, r: SpRecord): DnsRecord | null {
    const type = str(r.type).toUpperCase();
    if (!LISTED.has(type)) return null;
    const name = this.nameOf(zone, r);
    const content = this.contentOf(r);
    const out: DnsRecord = { id: syntheticId(type, name, content), type: type as DnsRecordType, name, content };
    if (typeof r.ttl === "number") out.ttl = r.ttl;
    if (type === "MX" && typeof r.preference === "number") out.priority = r.preference;
    if (type === "SRV" && typeof r.priority === "number") out.priority = r.priority;
    return out;
  }

  private fail(res: HttpResult, what: string): DnsProviderError {
    const body = (res.data && typeof res.data === "object" ? res.data : {}) as SpError;
    const kind = kindForStatus(res.status);
    let msg: string;
    if (res.status === 401) msg = "Spaceship rejected the API key or secret (401).";
    else if (res.status === 403) msg = "Spaceship refused the call (403): give the key the domains read and DNS records read/write scopes in API Manager.";
    else if (res.status === 429) msg = "Spaceship rate limit hit; try again in a few minutes.";
    else {
      const detail = body.detail || body.message || body.title || (typeof res.data === "string" ? res.data.slice(0, 200) : "");
      msg = `Spaceship ${what} failed (HTTP ${res.status})${detail ? `: ${detail}` : ""}`;
    }
    return new DnsProviderError(this.clean(msg), kind, res.status);
  }

  /** Never let a secret into a message, whatever the API echoed. */
  private clean(msg: string): string {
    let m = msg;
    for (const s of [this.key, this.secret]) if (s.length >= 4) m = m.split(s).join("***");
    return m.slice(0, 400);
  }
}
