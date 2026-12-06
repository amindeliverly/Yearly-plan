import type { DnsCredentials, DnsProvider, DnsRecord, DnsRecordType, DnsZone, NewDnsRecord, VerifyResult } from "../types.js";
import { DnsProviderError } from "../types.js";
import { providerInfo } from "../catalog.js";
import { fullName, http, kindForStatus, normName, relativeName, unquoteTxt, withDnsLock, zoneCandidates } from "../util.js";

const GANDI_API = "https://api.gandi.net/v5";
const RECORD_TYPES = new Set<DnsRecordType>(["A", "AAAA", "CNAME", "MX", "TXT", "NS", "SRV", "CAA"]);
// LiveDNS accepts rrset_ttl from 300 (catalog minTtl) to 30 days
const MAX_TTL = 2_592_000;
// one TXT character-string holds at most 255 characters; longer text is sent as several
const TXT_CHUNK = 255;

interface GandiRrset {
  rrset_name?: string;
  rrset_type?: string;
  rrset_ttl?: number;
  rrset_values?: string[];
}

interface GandiDomain {
  nameserver?: { current?: string; hosts?: string[] };
  nameservers?: string[];
}

/**
 * Gandi LiveDNS adapter, API v5 (zone.id === the domain).
 *
 * Auth: a personal access token (Authorization: Bearer). The legacy "Apikey" scheme is
 * retired and not supported here.
 *
 * LiveDNS stores records as rrsets: one (name, type) holds a list of values, with one TTL
 * and no per-record ids. A write replaces the whole rrset, so createRecord and deleteRecord
 * read the rrset, change only their own value, write it back and read it again to confirm,
 * all under withDnsLock("gandi:<zone>") so two changes on one domain can't overwrite each
 * other. The rrset keeps the TTL it already had (changing it would change the other
 * values); a new rrset gets the requested TTL.
 *
 * Record ids are synthetic and stable: "TYPE|full name|value", where value is the bare
 * TXT text, "priority target" for MX/SRV, the target without trailing dot for CNAME/NS,
 * else the value as Gandi lists it. TXT is written quoted (Gandi's zone-file form);
 * targets are written as absolute names with a trailing dot (a bare name is relative to
 * the zone in LiveDNS).
 *
 * Gandi rate-limits each token and answers HTTP 429 past the limit.
 */
export class GandiProvider implements DnsProvider {
  readonly kind = "gandi" as const;
  constructor(private readonly creds: DnsCredentials) {}

  private authHeader(): Record<string, string> {
    const token = (this.creds.token ?? "").trim();
    if (!token) throw new DnsProviderError("The Gandi personal access token is missing.", "auth");
    return { Authorization: `Bearer ${token}` };
  }

  /** One API call; a refusal becomes a DnsProviderError with Gandi's message (never the token). */
  private async call<T>(method: string, path: string, json?: unknown): Promise<T> {
    const res = await http<T>(`${GANDI_API}${path}`, { method, headers: this.authHeader(), json });
    if (res.status >= 200 && res.status < 300) return res.data;
    const msg = errorMessage(res.data) || res.text.slice(0, 200) || "no details";
    throw new DnsProviderError(`Gandi API error (${res.status}): ${msg}`, errorKind(res.status, msg), res.status);
  }

  async verify(): Promise<VerifyResult> {
    try {
      let me: { username?: string; email?: string } | null = null;
      try {
        me = await this.call<{ username?: string; email?: string }>("GET", "/organization/user-info");
      } catch (e) {
        // 401 is a bad token; a 403 only means this token may not read the user's profile
        if (!(e instanceof DnsProviderError) || e.status !== 403) throw e;
      }
      // a token can be valid yet lack the LiveDNS permission: then every record write fails
      try {
        await this.call("GET", "/livedns/domains?per_page=1");
      } catch (e) {
        if (e instanceof DnsProviderError && e.status === 403) {
          return { ok: false, error: "The Gandi token can't read LiveDNS: give it “Manage domain name technical configurations”." };
        }
        throw e;
      }
      return { ok: true, identity: me?.email || me?.username || undefined };
    } catch (e) {
      return { ok: false, error: (e as Error).message };
    }
  }

  async findZone(domain: string): Promise<DnsZone | null> {
    for (const candidate of zoneCandidates(domain)) {
      try {
        await this.call("GET", `/livedns/domains/${encodeURIComponent(candidate)}`);
      } catch (e) {
        // 404: no LiveDNS zone by that name; 403: a token limited to other domains
        if (e instanceof DnsProviderError && (e.status === 404 || e.status === 403 || e.kind === "invalid")) continue;
        throw e;
      }
      const { status, nameServers } = await this.delegation(candidate);
      return { id: candidate, name: candidate, status, nameServers };
    }
    return null;
  }

  /**
   * Whether the domain's nameservers are LiveDNS. Only Gandi-registered domains say so
   * (domain API); for a domain registered elsewhere, or a token without that permission,
   * the answer is "unknown".
   */
  private async delegation(domain: string): Promise<{ status: DnsZone["status"]; nameServers?: string[] }> {
    let d: GandiDomain;
    try {
      d = await this.call<GandiDomain>("GET", `/domain/domains/${encodeURIComponent(domain)}`);
    } catch (e) {
      if (e instanceof DnsProviderError && (e.kind === "rate_limited" || e.kind === "unavailable")) throw e;
      return { status: "unknown" };
    }
    const hosts = (d?.nameserver?.hosts ?? d?.nameservers ?? []).map(normName).filter(Boolean);
    const nameServers = hosts.length ? hosts : undefined;
    const current = (d?.nameserver?.current ?? "").toLowerCase();
    if (current === "livedns") return { status: "active", nameServers };
    if (current) return { status: "external_ns", nameServers };
    if (!hosts.length) return { status: "unknown" };
    return { status: hosts.some((h) => /(^|\.)gandi\.net$/.test(h)) ? "active" : "external_ns", nameServers };
  }

  async listRecords(zone: DnsZone, filter?: { type?: DnsRecordType; name?: string }): Promise<DnsRecord[]> {
    const base = `/livedns/domains/${encodeURIComponent(zone.id)}/records`;
    // a name outside the zone has no records here (as Cloudflare answers)
    if (filter?.name && !inZone(filter.name, zone.id)) return [];
    let rrsets: GandiRrset[];
    if (filter?.name && filter.type) {
      const one = await this.getRrset(zone.id, relativeName(filter.name, zone.id), filter.type);
      rrsets = one ? [one] : [];
    } else if (filter?.name) {
      rrsets = await this.callOrEmpty<GandiRrset[]>(`${base}/${pathName(relativeName(filter.name, zone.id))}`);
    } else {
      rrsets = await this.callOrEmpty<GandiRrset[]>(base);
    }
    const want = filter?.name ? normName(filter.name) : undefined;
    const out: DnsRecord[] = [];
    for (const rr of Array.isArray(rrsets) ? rrsets : []) {
      for (const rec of expand(rr, zone.id)) {
        if (filter?.type && rec.type !== filter.type) continue;
        if (want && rec.name !== want) continue;
        out.push(rec);
      }
    }
    return out;
  }

  async createRecord(zone: DnsZone, record: NewDnsRecord): Promise<string> {
    const type = record.type;
    const name = normName(record.name);
    const rel = relativeName(name, zone.id);
    const value = toValue(record);
    const key = valueKey(type, value);
    const id = recordId(type, name, key);
    return withDnsLock(`gandi:${zone.id}`, async () => {
      const before = await this.getRrset(zone.id, rel, type);
      const values = before?.rrset_values ?? [];
      // LiveDNS values are a set: the same value twice is the same record, nothing to write
      if (values.some((v) => valueKey(type, v) === key)) return id;
      const ttl = before?.rrset_ttl ?? clampTtl(record.ttl);
      await this.call("PUT", this.rrsetPath(zone.id, rel, type), { rrset_values: [...values, value], rrset_ttl: ttl });
      await this.confirm(zone.id, rel, type, [...values.map((v) => valueKey(type, v)), key], []);
      return id;
    });
  }

  async deleteRecord(zone: DnsZone, recordId: string): Promise<void> {
    const { type, name, key } = parseId(recordId);
    const rel = relativeName(name, zone.id);
    await withDnsLock(`gandi:${zone.id}`, async () => {
      const before = await this.getRrset(zone.id, rel, type);
      const values = before?.rrset_values ?? [];
      const keep = values.filter((v) => valueKey(type, v) !== key);
      if (keep.length === values.length) throw new DnsProviderError(`Gandi has no ${type} record ${name} with that value.`, "not_found", 404);
      if (keep.length) {
        await this.call("PUT", this.rrsetPath(zone.id, rel, type), { rrset_values: keep, rrset_ttl: before?.rrset_ttl ?? clampTtl(undefined) });
      } else {
        await this.call("DELETE", this.rrsetPath(zone.id, rel, type));
      }
      await this.confirm(zone.id, rel, type, keep.map((v) => valueKey(type, v)), [key]);
    });
  }

  private rrsetPath(zone: string, rel: string, type: string): string {
    return `/livedns/domains/${encodeURIComponent(zone)}/records/${pathName(rel)}/${encodeURIComponent(type)}`;
  }

  private async getRrset(zone: string, rel: string, type: string): Promise<GandiRrset | null> {
    try {
      const rr = await this.call<GandiRrset>("GET", this.rrsetPath(zone, rel, type));
      return rr && typeof rr === "object" ? rr : null;
    } catch (e) {
      if (e instanceof DnsProviderError && e.status === 404) return null;
      throw e;
    }
  }

  private async callOrEmpty<T extends unknown[]>(path: string): Promise<T> {
    try {
      return await this.call<T>("GET", path);
    } catch (e) {
      if (e instanceof DnsProviderError && e.status === 404) return [] as unknown as T;
      throw e;
    }
  }

  /** Read the rrset back: every value in `present` must be there and none of `absent`. */
  private async confirm(zone: string, rel: string, type: string, present: string[], absent: string[]): Promise<void> {
    const after = await this.getRrset(zone, rel, type);
    const keys = new Set((after?.rrset_values ?? []).map((v) => valueKey(type, v)));
    const missing = present.filter((k) => !keys.has(k)).length;
    const left = absent.filter((k) => keys.has(k)).length;
    if (missing || left) {
      throw new DnsProviderError(
        `Gandi's ${type} records for ${fullName(rel, zone)} are not as written (${missing} missing, ${left} not removed); check the zone.`,
        "other",
      );
    }
  }
}

function errorMessage(data: unknown): string {
  if (!data || typeof data !== "object") return "";
  const d = data as { message?: string; cause?: string; errors?: Array<{ name?: string; description?: string }> };
  const parts = [d.message, d.cause && d.cause !== d.message ? d.cause : undefined];
  for (const e of Array.isArray(d.errors) ? d.errors : []) parts.push([e.name, e.description].filter(Boolean).join(": "));
  return parts.filter(Boolean).join("; ").slice(0, 300);
}

function errorKind(status: number, msg: string): DnsProviderError["kind"] {
  if (status === 409 || /already exists/i.test(msg)) return "duplicate";
  return kindForStatus(status);
}

function inZone(name: string, zone: string): boolean {
  const n = normName(name);
  const z = normName(zone);
  return n === z || n.endsWith(`.${z}`);
}

function clampTtl(ttl: number | undefined): number {
  const min = providerInfo("gandi").minTtl;
  return Math.min(Math.max(ttl ?? min, min), MAX_TTL);
}

/** rrset names go in the path; "@" (the apex) and "*" stay as they are. */
function pathName(rel: string): string {
  return encodeURIComponent(rel).replace(/%40/g, "@");
}

/** Absolute target with the trailing dot LiveDNS needs. */
function absolute(target: string): string {
  const t = target.trim();
  return t.endsWith(".") ? t.toLowerCase() : `${normName(t)}.`;
}

/** TXT text → LiveDNS value: quoted, inner quotes escaped, split into 255-character strings. */
function quoteTxt(text: string): string {
  const chunks: string[] = [];
  for (let i = 0; i < text.length || chunks.length === 0; i += TXT_CHUNK) chunks.push(text.slice(i, i + TXT_CHUNK));
  return chunks.map((c) => `"${c.replace(/"/g, '\\"')}"`).join(" ");
}

/** A record we write → its LiveDNS value string. */
function toValue(r: NewDnsRecord): string {
  switch (r.type) {
    case "TXT":
      return quoteTxt(unquoteTxt(r.content));
    case "MX":
      return `${r.priority ?? 10} ${absolute(r.content)}`;
    case "SRV":
      // content "weight port target"; the priority goes first
      return `${r.priority ?? 10} ${r.content.trim().replace(/\.$/, "")}.`;
    case "CNAME":
    case "NS":
      return absolute(r.content);
    default:
      return r.content.trim();
  }
}

/** The part of a record id that names its value; equal for the same record however Gandi formats it. */
function valueKey(type: string, raw: string): string {
  if (type === "TXT") return unquoteTxt(raw);
  return raw.trim().replace(/\.$/, "").replace(/\s+/g, " ").toLowerCase();
}

function recordId(type: string, name: string, key: string): string {
  return `${type}|${name}|${key}`;
}

function parseId(id: string): { type: DnsRecordType; name: string; key: string } {
  const [type, name, ...rest] = id.split("|");
  if (!type || !name || rest.length === 0 || !RECORD_TYPES.has(type as DnsRecordType)) {
    throw new DnsProviderError("Not a Gandi record id (expected TYPE|name|value).", "invalid");
  }
  return { type: type as DnsRecordType, name: normName(name), key: rest.join("|") };
}

/** One rrset → one DnsRecord per value. */
function expand(rr: GandiRrset, zone: string): DnsRecord[] {
  const type = String(rr.rrset_type ?? "").toUpperCase() as DnsRecordType;
  if (!RECORD_TYPES.has(type)) return [];
  const name = fullName(rr.rrset_name, zone);
  const out: DnsRecord[] = [];
  for (const raw of rr.rrset_values ?? []) {
    let content = raw.trim();
    let priority: number | undefined;
    if (type === "TXT") content = unquoteTxt(raw);
    else if (type === "MX" || type === "SRV") {
      const m = /^(\d+)\s+(.+)$/.exec(content);
      if (m) {
        priority = Number(m[1]);
        content = m[2]!;
      }
      content = type === "MX" ? normName(content) : content.replace(/\.$/, "");
    } else if (type === "CNAME" || type === "NS") content = normName(content);
    out.push({ id: recordId(type, name, valueKey(type, raw)), type, name, content, ttl: rr.rrset_ttl, priority });
  }
  return out;
}
