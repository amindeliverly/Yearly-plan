import type { DnsCredentials, DnsProvider, DnsRecord, DnsRecordType, DnsZone, NewDnsRecord, VerifyResult } from "../types.js";
import { DnsProviderError } from "../types.js";
import { providerInfo } from "../catalog.js";
import { fullName, http, normName, relativeName, unquoteTxt, zoneCandidates } from "../util.js";

const NS_API = "https://www.namesilo.com/api";
const RECORD_TYPES = new Set<DnsRecordType>(["A", "AAAA", "CNAME", "MX", "TXT", "NS", "SRV", "CAA"]);

// NameSilo reply codes (api-reference "Response Codes"). 300 = success; 301/302 are
// "success, with a note" on registrations and never come from the DNS calls we make.
const OK_CODES = new Set(["300", "301", "302"]);
// 109 no key, 110 invalid key, 111 invalid user, 112 sub-accounts can't use the API,
// 113 the key is restricted to other IPs, 120 key not passed as GET
const AUTH_CODES = new Set(["109", "110", "111", "112", "113", "120"]);
// 200: "Domain is not active, or does not belong to this user"
const NOT_FOUND_CODES = new Set(["200"]);
// 114 invalid domain syntax, 267 unsupported TLD: a sub-domain candidate, not ours
const BAD_DOMAIN_CODES = new Set(["114", "267"]);
// 115 registry not responding, 201 internal error
const UNAVAILABLE_CODES = new Set(["115", "201"]);

interface NsReply {
  code?: number | string;
  detail?: string;
  [k: string]: unknown;
}

interface NsRecord {
  record_id?: string;
  type?: string;
  host?: string;
  value?: string;
  ttl?: string | number;
  distance?: string | number;
}

/**
 * NameSilo adapter (registrar + DNS host: zone.id === the registered domain).
 *
 * API: every call is a GET to /api/<operation>?version=1&type=json&key=… and the HTTP
 * status is 200 even on failure: the real result is reply.code (300 = success). The key
 * travels in the query string, so no URL ever goes into an error message. Records have
 * ids (rrid), so writes are per record and never touch other records. Hosts come back as
 * full names and are written relative ("" = apex). NameSilo does not publish a request
 * limit; an HTTP 429 or 503 from its front end is read as rate_limited / unavailable.
 */
export class NameSiloProvider implements DnsProvider {
  readonly kind = "namesilo" as const;
  constructor(private readonly creds: DnsCredentials) {}

  private key(): string {
    const key = (this.creds.apiKey ?? "").trim();
    if (!key) throw new DnsProviderError("The NameSilo API key is missing.", "auth");
    return key;
  }

  /** One API call; a refusal becomes a DnsProviderError carrying NameSilo's detail, never the key. */
  private async call(operation: string, params: Record<string, string | number | undefined> = {}): Promise<NsReply> {
    const q = new URLSearchParams({ version: "1", type: "json", key: this.key() });
    for (const [k, v] of Object.entries(params)) if (v !== undefined) q.set(k, String(v));
    const res = await http<{ reply?: NsReply }>(`${NS_API}/${operation}?${q.toString()}`);
    if (res.status === 429) throw new DnsProviderError(`NameSilo ${operation}: too many requests, try again shortly`, "rate_limited", 429);
    if (res.status >= 500) throw new DnsProviderError(`NameSilo ${operation}: service unavailable (HTTP ${res.status})`, "unavailable", res.status);
    const reply = res.data && typeof res.data === "object" ? res.data.reply : undefined;
    if (!reply || typeof reply !== "object") {
      throw new DnsProviderError(`NameSilo ${operation}: unexpected answer (HTTP ${res.status})`, res.status === 403 ? "auth" : "other", res.status);
    }
    const code = String(reply.code ?? "");
    if (OK_CODES.has(code)) return reply;
    const detail = String(reply.detail ?? "no details").slice(0, 200);
    throw new DnsProviderError(`NameSilo ${operation}: ${detail} (code ${code})`, errorKind(code, detail), res.status);
  }

  async verify(): Promise<VerifyResult> {
    try {
      // the cheapest authenticated read; the API names no account, so there is no identity
      await this.call("getAccountBalance");
      return { ok: true };
    } catch (e) {
      return { ok: false, error: (e as Error).message };
    }
  }

  async findZone(domain: string): Promise<DnsZone | null> {
    for (const candidate of zoneCandidates(domain)) {
      let info: NsReply;
      try {
        info = await this.call("getDomainInfo", { domain: candidate });
      } catch (e) {
        if (e instanceof DnsProviderError && (e.kind === "not_found" || e.kind === "invalid")) continue;
        throw e;
      }
      const nameServers = readNameServers(info.nameservers);
      return { id: candidate, name: candidate, status: nsStatus(nameServers), nameServers };
    }
    return null;
  }

  async listRecords(zone: DnsZone, filter?: { type?: DnsRecordType; name?: string }): Promise<DnsRecord[]> {
    const reply = await this.call("dnsListRecords", { domain: zone.id });
    const want = filter?.name ? normName(filter.name) : undefined;
    const out: DnsRecord[] = [];
    for (const r of asList<NsRecord>(reply.resource_record)) {
      const rec = toRecord(r, zone.id);
      if (!rec) continue;
      if (filter?.type && rec.type !== filter.type) continue;
      if (want && rec.name !== want) continue;
      out.push(rec);
    }
    return out;
  }

  async createRecord(zone: DnsZone, record: NewDnsRecord): Promise<string> {
    const minTtl = providerInfo("namesilo").minTtl;
    const host = relativeName(record.name, zone.id);
    const reply = await this.call("dnsAddRecord", {
      domain: zone.id,
      rrtype: record.type,
      // NameSilo wants the host part only; blank is the apex
      rrhost: host === "@" ? "" : host,
      // sent bare: NameSilo stores the TXT text as given
      rrvalue: record.type === "TXT" ? unquoteTxt(record.content) : record.content,
      rrttl: Math.max(record.ttl ?? minTtl, minTtl),
      rrdistance: record.type === "MX" || record.type === "SRV" ? (record.priority ?? 10) : undefined,
    });
    const id = reply.record_id;
    if (id === undefined || id === null || String(id) === "") {
      throw new DnsProviderError("NameSilo created the record but returned no id.", "other");
    }
    return String(id);
  }

  async deleteRecord(zone: DnsZone, recordId: string): Promise<void> {
    await this.call("dnsDeleteRecord", { domain: zone.id, rrid: recordId });
  }
}

function errorKind(code: string, detail: string): DnsProviderError["kind"] {
  if (AUTH_CODES.has(code)) return "auth";
  if (NOT_FOUND_CODES.has(code)) return "not_found";
  if (BAD_DOMAIN_CODES.has(code)) return "invalid";
  if (UNAVAILABLE_CODES.has(code)) return "unavailable";
  // 280 "DNS modification error": the detail says which
  if (/already exists|duplicate/i.test(detail)) return "duplicate";
  if (/does not exist|not found|invalid (rrid|record)/i.test(detail)) return "not_found";
  if (code === "280" || code === "108") return "invalid";
  return "other";
}

/** NameSilo's JSON comes from XML: a list with one item can arrive as a bare object. */
function asList<T>(v: unknown): T[] {
  if (v === undefined || v === null || v === "") return [];
  return (Array.isArray(v) ? v : [v]) as T[];
}

/** Accepts [{nameserver: "ns1…"}], {nameserver: [...]} or plain strings. */
function readNameServers(v: unknown): string[] {
  const raw = v && typeof v === "object" && !Array.isArray(v) && "nameserver" in v ? (v as { nameserver: unknown }).nameserver : v;
  const out: string[] = [];
  for (const item of asList<unknown>(raw)) {
    const name = typeof item === "string" ? item : item && typeof item === "object" ? (item as { nameserver?: unknown }).nameserver : undefined;
    if (typeof name === "string" && name.trim()) out.push(normName(name));
  }
  return out;
}

/** NameSilo's own DNS answers on ns1-3.dnsowl.com; anything else means the records here are not live. */
function nsStatus(nameServers: string[]): DnsZone["status"] {
  if (nameServers.length === 0) return "unknown";
  return nameServers.some((n) => /(^|\.)(dnsowl\.com|namesilo\.com)$/.test(n)) ? "active" : "external_ns";
}

function toRecord(r: NsRecord, zone: string): DnsRecord | null {
  const type = String(r.type ?? "").toUpperCase() as DnsRecordType;
  if (!RECORD_TYPES.has(type) || r.record_id === undefined) return null;
  const value = String(r.value ?? "");
  const ttl = Number(r.ttl);
  const distance = Number(r.distance);
  return {
    id: String(r.record_id),
    type,
    // hosts come back as full names ("www.example.com", the apex as "example.com")
    name: fullName(r.host, zone),
    content: type === "TXT" ? unquoteTxt(value) : ["CNAME", "MX", "NS"].includes(type) ? normName(value) : value,
    ttl: Number.isFinite(ttl) && ttl > 0 ? ttl : undefined,
    priority: (type === "MX" || type === "SRV") && Number.isFinite(distance) ? distance : undefined,
  };
}
