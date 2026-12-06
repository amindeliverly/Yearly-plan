import { providerInfo } from "../catalog.js";
import type { DnsCredentials, DnsProvider, DnsRecord, DnsRecordType, DnsZone, NewDnsRecord, VerifyResult } from "../types.js";
import { DnsProviderError } from "../types.js";
import { fullName, http, kindForStatus, normName, relativeName, unquoteTxt, withDnsLock, zoneCandidates, type HttpResult } from "../util.js";

/**
 * GoDaddy (Domains API v1, https://developer.godaddy.com/doc/endpoint/domains). A
 * registrar: the zone is the registered domain. Auth header "sso-key KEY:SECRET" with a
 * Production key (OTE keys only reach GoDaddy's test system).
 *
 * Records have no ids, so one is named "TYPE|full.name|content" (content as listed: TXT
 * unquoted, targets lower case without the trailing dot). Writes:
 *   create → PATCH /domains/{d}/records, which appends and keeps every other record;
 *   delete → PUT /domains/{d}/records/{type}/{name} with that set minus the one value
 *            (that PUT replaces the whole type+name set), or DELETE of the set when the
 *            value was its only member.
 * Both run under withDnsLock("godaddy:<zone>") and re-read the set to confirm.
 *
 * Access: GoDaddy opens the Domains API only to accounts that meet its rule (enough
 * domains, or a Domain Pro plan); others get 403 ACCESS_DENIED on every call.
 * Rate limit: 60 requests a minute per endpoint (429 TOO_MANY_REQUESTS with retryAfterSec).
 */

const BASE = "https://api.godaddy.com/v1";
const MAX_TTL = 604_800;
const LISTED = new Set<string>(["A", "AAAA", "CNAME", "MX", "TXT", "NS", "SRV", "CAA"]);
const WRITABLE = new Set<string>(["A", "AAAA", "CNAME", "MX", "TXT", "NS"]);

interface GdRecord {
  type?: string;
  name?: string;
  data?: string;
  ttl?: number;
  priority?: number;
  port?: number;
  weight?: number;
  service?: string;
  protocol?: string;
}

interface GdDomain {
  domain?: string;
  status?: string;
  nameServers?: string[] | null;
}

interface GdError {
  code?: string;
  message?: string;
  retryAfterSec?: number;
}

/** A path segment; GoDaddy expects "@" for the apex as is. */
function seg(s: string): string {
  return encodeURIComponent(s).replace(/%40/g, "@");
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

function isRecord<T>(v: T | null): v is T {
  return v !== null;
}

export class GoDaddyProvider implements DnsProvider {
  readonly kind = "godaddy" as const;
  private readonly key: string;
  private readonly secret: string;

  constructor(private readonly creds: DnsCredentials) {
    this.key = (creds.apiKey ?? "").trim();
    this.secret = (creds.apiSecret ?? "").trim();
  }

  async verify(): Promise<VerifyResult> {
    try {
      // the cheapest authenticated read; GoDaddy's v1 API names no account owner
      const res = await this.req<GdDomain[]>("GET", "/domains?limit=1");
      if (res.status === 200) return { ok: true };
      return { ok: false, error: this.fail(res, "key check").message };
    } catch (e) {
      return { ok: false, error: this.clean((e as Error).message ?? String(e)) };
    }
  }

  async findZone(domain: string): Promise<DnsZone | null> {
    let accountReadable: boolean | undefined;
    for (const cand of zoneCandidates(domain)) {
      const res = await this.req<GdDomain>("GET", `/domains/${seg(cand)}`);
      if (res.status === 200) return this.toZone(cand, res.data);
      // not a domain of this account (or not a registrable name): try the next one up
      if (res.status === 400 || res.status === 404 || res.status === 422) continue;
      if (res.status === 403) {
        // 403 means either "another shopper's domain" or "this account has no API access";
        // one account-level read tells them apart
        accountReadable ??= (await this.req("GET", "/domains?limit=1")).status === 200;
        if (accountReadable) continue;
      }
      throw this.fail(res, `lookup of ${cand}`);
    }
    return null;
  }

  async listRecords(zone: DnsZone, filter?: { type?: DnsRecordType; name?: string }): Promise<DnsRecord[]> {
    const type = filter?.type;
    const name = filter?.name ? normName(filter.name) : undefined;
    let path = `/domains/${seg(zone.name)}/records`;
    if (type) path += `/${type}` + (name ? `/${seg(relativeName(name, zone.name))}` : "");
    const raw = await this.readRaw(path);
    return raw
      .map((r) => this.toRecord(zone, r))
      .filter(isRecord)
      .filter((r) => (!type || r.type === type) && (!name || r.name === name));
  }

  async createRecord(zone: DnsZone, record: NewDnsRecord): Promise<string> {
    const type = record.type;
    if (!WRITABLE.has(type)) throw new DnsProviderError(`GoDaddy: adding ${type} records is not supported here`, "not_supported");
    const name = normName(record.name);
    const rel = relativeName(name, zone.name);
    const content = type === "TXT" ? unquoteTxt(record.content) : record.content.trim();
    if (!content) throw new DnsProviderError("GoDaddy: the record has no content", "invalid");
    const id = syntheticId(type, name, normContent(type, content));
    const setPath = `/domains/${seg(zone.name)}/records/${type}/${seg(rel)}`;

    return withDnsLock(`godaddy:${zone.name}`, async () => {
      const before = (await this.readRaw(setPath)).map((r) => this.toRecord(zone, r)).filter(isRecord);
      if (before.some((r) => r.id === id)) return id;

      const item: GdRecord = { type, name: rel, data: content, ttl: clampTtl(record.ttl, providerInfo("godaddy").minTtl) };
      if (type === "MX") item.priority = record.priority ?? 10;
      // PATCH appends to the zone; unlike PUT it never replaces the type+name set
      const res = await this.req("PATCH", `/domains/${seg(zone.name)}/records`, [item]);
      if (res.status !== 200 && res.status !== 204) throw this.fail(res, `adding the ${type} record on ${name}`);

      const after = new Set((await this.readRaw(setPath)).map((r) => this.toRecord(zone, r)?.id));
      if (!after.has(id)) throw new DnsProviderError(`GoDaddy accepted the ${type} record on ${name} but it is not there on re-read`, "other");
      const lost = before.filter((r) => !after.has(r.id));
      if (lost.length) {
        throw new DnsProviderError(`GoDaddy: ${lost.length} other ${type} record(s) on ${name} are gone after the change; check the domain in GoDaddy`, "other");
      }
      return id;
    });
  }

  async deleteRecord(zone: DnsZone, recordId: string): Promise<void> {
    const target = parseSyntheticId(recordId);
    if (!target) throw new DnsProviderError("GoDaddy: not a record id from this adapter", "invalid");
    const id = syntheticId(target.type, target.name, target.content);
    const rel = relativeName(target.name, zone.name);
    const setPath = `/domains/${seg(zone.name)}/records/${target.type}/${seg(rel)}`;

    await withDnsLock(`godaddy:${zone.name}`, async () => {
      const raw = await this.readRaw(setPath);
      const keep = raw.filter((r) => this.toRecord(zone, r)?.id !== id);
      if (keep.length === raw.length) throw new DnsProviderError(`GoDaddy: the ${target.type} record on ${target.name} is not there`, "not_found");

      // PUT replaces the whole type+name set, so it carries every other value as read
      const res = keep.length ? await this.req("PUT", setPath, keep.map(putItem)) : await this.req("DELETE", setPath);
      if (res.status !== 200 && res.status !== 204) throw this.fail(res, `removing the ${target.type} record on ${target.name}`);

      const after = new Set((await this.readRaw(setPath)).map((r) => this.toRecord(zone, r)?.id));
      if (after.has(id)) throw new DnsProviderError(`GoDaddy still lists the ${target.type} record on ${target.name} after removing it`, "other");
      const lost = keep.map((r) => this.toRecord(zone, r)?.id).filter((k) => k !== undefined && !after.has(k));
      if (lost.length) {
        throw new DnsProviderError(`GoDaddy: ${lost.length} other ${target.type} record(s) on ${target.name} are gone after the change; check the domain in GoDaddy`, "other");
      }
    });
  }

  // ── internals ───────────────────────────────────────────────────────────

  private async req<T = unknown>(method: string, path: string, json?: unknown): Promise<HttpResult<T>> {
    if (!this.key || !this.secret) throw new DnsProviderError("GoDaddy: the API key and the API secret are both required", "auth");
    return http<T>(`${BASE}${path}`, { method, json, headers: { Authorization: `sso-key ${this.key}:${this.secret}` } });
  }

  private async readRaw(path: string): Promise<GdRecord[]> {
    const res = await this.req<GdRecord[]>("GET", path);
    if (res.status !== 200) throw this.fail(res, "record read");
    return Array.isArray(res.data) ? res.data : [];
  }

  private toZone(name: string, d: GdDomain): DnsZone {
    const ns = (Array.isArray(d?.nameServers) ? d.nameServers : []).map((n) => normName(String(n))).filter(Boolean);
    const st = String(d?.status ?? "").toUpperCase();
    let status: DnsZone["status"];
    if (ns.length && !ns.every((n) => n.endsWith(".domaincontrol.com"))) status = "external_ns";
    else if (st.startsWith("PENDING")) status = "pending";
    else if (ns.length && st === "ACTIVE") status = "active";
    else status = "unknown";
    return { id: name, name, status, nameServers: ns };
  }

  private toRecord(zone: DnsZone, r: GdRecord): DnsRecord | null {
    const type = String(r.type ?? "").toUpperCase();
    if (!LISTED.has(type)) return null;
    const name = fullName(r.name ?? "@", zone.name);
    let data = String(r.data ?? "");
    // GoDaddy writes the apex as "@" in targets too (www CNAME @)
    if ((type === "CNAME" || type === "MX" || type === "NS") && data.trim() === "@") data = zone.name;
    const content = normContent(type, data);
    const out: DnsRecord = { id: syntheticId(type, name, content), type: type as DnsRecordType, name, content };
    if (typeof r.ttl === "number") out.ttl = r.ttl;
    if (typeof r.priority === "number" && (type === "MX" || type === "SRV")) out.priority = r.priority;
    return out;
  }

  private fail(res: HttpResult, what: string): DnsProviderError {
    const body = (res.data && typeof res.data === "object" ? res.data : {}) as GdError;
    let kind = kindForStatus(res.status);
    if (body.code === "DUPLICATE_RECORD") kind = "duplicate";
    if (body.code === "TOO_MANY_REQUESTS") kind = "rate_limited";
    let msg: string;
    if (res.status === 401) msg = "GoDaddy rejected the API key or secret (401). Use a Production key, not an OTE one.";
    else if (res.status === 403)
      msg = "GoDaddy denied access (403): it opens the Domains API only to accounts that meet its rule (enough domains, or a Domain Pro plan).";
    else if (kind === "rate_limited")
      msg = `GoDaddy rate limit hit (60 calls a minute)${body.retryAfterSec ? `; try again in ${body.retryAfterSec}s` : ""}.`;
    else {
      const detail = body.message || body.code || (typeof res.data === "string" ? res.data.slice(0, 200) : "");
      msg = `GoDaddy ${what} failed (HTTP ${res.status})${detail ? `: ${detail}` : ""}`;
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

/** A GET record → an item of PUT /records/{type}/{name}: the type and name come from the path. */
function putItem(r: GdRecord): GdRecord {
  const out: GdRecord = { data: r.data ?? "", ttl: r.ttl ?? 3600 };
  if (r.priority !== undefined) out.priority = r.priority;
  if (r.port !== undefined) out.port = r.port;
  if (r.weight !== undefined) out.weight = r.weight;
  if (r.service !== undefined) out.service = r.service;
  if (r.protocol !== undefined) out.protocol = r.protocol;
  return out;
}
