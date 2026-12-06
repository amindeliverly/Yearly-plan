import type { DnsCredentials, DnsProvider, DnsRecord, DnsRecordType, DnsZone, NewDnsRecord, VerifyResult } from "../types.js";
import { DnsProviderError } from "../types.js";
import { providerInfo } from "../catalog.js";
import { http, kindForStatus, normName, unquoteTxt, zoneCandidates } from "../util.js";

const CF_API = "https://api.cloudflare.com/client/v4";
const PER_PAGE = 100;
// a zone with more TXT records than this on one name is not one of ours
const MAX_PAGES = 50;

interface CfError {
  code: number;
  message: string;
}

interface CfEnvelope<T> {
  success?: boolean;
  errors?: CfError[];
  result?: T;
  result_info?: { page?: number; per_page?: number; total_pages?: number; count?: number; total_count?: number };
}

interface CfZone {
  id: string;
  name: string;
  status: string;
  name_servers?: string[];
}

interface CfRecord {
  id: string;
  // always sent by Cloudflare; optional here so a trimmed answer can't crash the parser
  type?: string;
  name?: string;
  content: string;
  ttl?: number;
  priority?: number;
}

// Cloudflare error codes that mean the record is already there.
const DUPLICATE_CODES = new Set([81057, 81058]);
// Codes Cloudflare answers with HTTP 400 for a key or token it does not accept.
const AUTH_CODES = new Set([6003, 6103, 6111, 9103, 9106, 9109, 10000, 10001]);
const RATE_CODES = new Set([971, 10429]);

/**
 * Cloudflare adapter. Two ways to sign in (catalog.ts): an API token ("token":
 * Authorization: Bearer) or the account's Global API key ("global_key": X-Auth-Email +
 * X-Auth-Key). TXT content is sent bare, as the Settings-key code did in production;
 * Cloudflare stores it quoted, so listings are unquoted.
 */
export class CloudflareProvider implements DnsProvider {
  readonly kind = "cloudflare" as const;
  constructor(private readonly creds: DnsCredentials) {}

  /** The sign-in mode: the saved authType, else what the fields say. */
  private mode(): "token" | "global_key" {
    const t = (this.creds.authType ?? "").trim();
    if (t === "token" || t === "global_key") return t;
    return (this.creds.apiToken ?? "").trim() ? "token" : "global_key";
  }

  private authHeaders(): Record<string, string> {
    if (this.mode() === "token") {
      const token = (this.creds.apiToken ?? "").trim();
      if (!token) throw new DnsProviderError("The Cloudflare API token is missing.", "auth");
      return { Authorization: `Bearer ${token}` };
    }
    const email = (this.creds.email ?? "").trim();
    const key = (this.creds.apiKey ?? "").trim();
    if (!email || !key) throw new DnsProviderError("The Cloudflare account email or Global API key is missing.", "auth");
    return { "X-Auth-Email": email, "X-Auth-Key": key };
  }

  /** One API call; a refusal becomes a DnsProviderError (the message is Cloudflare's, never a key). */
  private async call<T>(method: string, path: string, json?: unknown): Promise<CfEnvelope<T>> {
    const res = await http<CfEnvelope<T>>(`${CF_API}${path}`, { method, headers: this.authHeaders(), json });
    const body = (res.data && typeof res.data === "object" ? res.data : {}) as CfEnvelope<T>;
    if (res.status >= 200 && res.status < 300 && body.success !== false) return body;
    const errors = Array.isArray(body.errors) ? body.errors : [];
    const msg = errors.map((e) => `${e.code}: ${e.message}`).join("; ") || res.text.slice(0, 200) || "no details";
    throw new DnsProviderError(`Cloudflare API error (${res.status}): ${msg}`, errorKind(res.status, errors), res.status);
  }

  async verify(): Promise<VerifyResult> {
    try {
      if (this.mode() === "token") {
        try {
          const r = await this.call<{ status?: string }>("GET", "/user/tokens/verify");
          const status = r.result?.status;
          if (status && status !== "active") return { ok: false, error: `The Cloudflare API token is ${status}.` };
          return { ok: true };
        } catch (e) {
          // An account-owned token can't use /user/tokens/verify; one zone read proves it works.
          if (!(e instanceof DnsProviderError) || e.kind !== "auth") throw e;
          await this.call<CfZone[]>("GET", "/zones?per_page=1");
          return { ok: true };
        }
      }
      const r = await this.call<{ email?: string }>("GET", "/user");
      return { ok: true, identity: r.result?.email ?? (this.creds.email ?? "").trim() };
    } catch (e) {
      return { ok: false, error: (e as Error).message };
    }
  }

  async findZone(domain: string): Promise<DnsZone | null> {
    // longest first: a delegated sub-zone (sub.example.com) wins over its parent
    for (const candidate of zoneCandidates(domain)) {
      const r = await this.call<CfZone[]>("GET", `/zones?name=${encodeURIComponent(candidate)}`);
      const zones = (r.result ?? []).filter((z) => normName(z.name) === candidate);
      if (zones.length === 0) continue;
      // One key can reach several Cloudflare accounts: a domain may sit as a pending copy in
      // one and live in another. The live one is the one whose records take effect.
      const z = zones.find((x) => x.status === "active") ?? zones[0]!;
      return { id: z.id, name: normName(z.name), status: zoneStatus(z.status), nameServers: z.name_servers };
    }
    return null;
  }

  async listRecords(zone: DnsZone, filter?: { type?: DnsRecordType; name?: string }): Promise<DnsRecord[]> {
    const q = new URLSearchParams();
    if (filter?.type) q.set("type", filter.type);
    if (filter?.name) q.set("name", normName(filter.name));
    q.set("per_page", String(PER_PAGE));
    const out: DnsRecord[] = [];
    for (let page = 1; page <= MAX_PAGES; page++) {
      q.set("page", String(page));
      const r = await this.call<CfRecord[]>("GET", `/zones/${encodeURIComponent(zone.id)}/dns_records?${q.toString()}`);
      const rows = r.result ?? [];
      for (const x of rows) {
        const rec = toRecord(x, filter);
        if (filter?.type && rec.type !== filter.type) continue;
        if (filter?.name && rec.name !== normName(filter.name)) continue;
        out.push(rec);
      }
      const total = r.result_info?.total_pages;
      if (rows.length < PER_PAGE || (typeof total === "number" && page >= total)) break;
    }
    return out;
  }

  async createRecord(zone: DnsZone, record: NewDnsRecord): Promise<string> {
    const minTtl = providerInfo("cloudflare").minTtl;
    const body: Record<string, unknown> = {
      type: record.type,
      name: normName(record.name),
      // bare, as before: Cloudflare quotes TXT content itself
      content: record.type === "TXT" ? unquoteTxt(record.content) : record.content,
      ttl: Math.max(record.ttl ?? minTtl, minTtl),
    };
    if (record.priority !== undefined) body.priority = record.priority;
    const r = await this.call<{ id: string }>("POST", `/zones/${encodeURIComponent(zone.id)}/dns_records`, body);
    const id = r.result?.id;
    if (!id) throw new DnsProviderError("Cloudflare created the record but returned no id.", "other");
    return id;
  }

  async deleteRecord(zone: DnsZone, recordId: string): Promise<void> {
    await this.call<unknown>("DELETE", `/zones/${encodeURIComponent(zone.id)}/dns_records/${encodeURIComponent(recordId)}`);
  }
}

/** Cloudflare zone status → the shared vocabulary (types.ts). */
function zoneStatus(s: string): DnsZone["status"] {
  if (s === "active") return "active";
  if (s === "pending" || s === "initializing") return "pending";
  // "moved": the domain's nameservers left Cloudflare, so records here have no effect
  if (s === "moved") return "external_ns";
  return "unknown";
}

function errorKind(status: number, errors: CfError[]): DnsProviderError["kind"] {
  if (errors.some((e) => DUPLICATE_CODES.has(e.code) || /identical record already exists|record already exists/i.test(e.message))) {
    return "duplicate";
  }
  if (status === 429 || errors.some((e) => RATE_CODES.has(e.code))) return "rate_limited";
  if (status === 401 || status === 403 || errors.some((e) => AUTH_CODES.has(e.code))) return "auth";
  return kindForStatus(status);
}

/** A record as Cloudflare lists it; a missing type or name falls back to what the query filtered on. */
function toRecord(x: CfRecord, filter?: { type?: DnsRecordType; name?: string }): DnsRecord {
  const type = String(x.type ?? filter?.type ?? "").toUpperCase() as DnsRecordType;
  return {
    id: x.id,
    type,
    name: normName(x.name ?? filter?.name ?? ""),
    content: type === "TXT" ? unquoteTxt(x.content) : ["CNAME", "MX", "NS"].includes(type) ? normName(x.content) : x.content,
    ttl: x.ttl,
    priority: x.priority,
  };
}
