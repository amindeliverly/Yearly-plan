import type { DnsCredentials, DnsProvider, DnsRecord, DnsRecordType, DnsZone, NewDnsRecord, VerifyResult } from "../types.js";
import { DnsProviderError } from "../types.js";
import { providerInfo } from "../catalog.js";
import { fullName, http, kindForStatus, normName, relativeName, unquoteTxt, zoneCandidates } from "../util.js";

const NC_API = "https://api.name.com/v4";
const RECORD_TYPES = new Set<DnsRecordType>(["A", "AAAA", "CNAME", "MX", "TXT", "NS", "SRV", "CAA"]);
// perPage may be up to 1000; a zone with more pages than this is not one of ours
const PER_PAGE = 1000;
const MAX_PAGES = 20;

interface NcRecord {
  id?: number | string;
  domainName?: string;
  host?: string;
  fqdn?: string;
  type?: string;
  answer?: string;
  ttl?: number;
  priority?: number;
}

interface NcDomain {
  domainName?: string;
  nameservers?: string[];
  locked?: boolean;
}

/**
 * Name.com adapter, API v4 (registrar: zone.id === the registered domain).
 *
 * Auth: HTTP Basic with the account username and a production API token (the sandbox,
 * api.dev.name.com, takes a separate "-test" username and token). Records have numeric
 * ids, so writes are per record and never touch other records. host is relative ("" =
 * apex); listings also carry the full name in fqdn. TTL minimum is 300.
 * Limits: 20 requests a second and 3,000 an hour per account; past that, HTTP 429.
 */
export class NameComProvider implements DnsProvider {
  readonly kind = "namecom" as const;
  constructor(private readonly creds: DnsCredentials) {}

  private authHeader(): Record<string, string> {
    const user = (this.creds.username ?? "").trim();
    const token = (this.creds.apiToken ?? "").trim();
    if (!user || !token) throw new DnsProviderError("The Name.com username or API token is missing.", "auth");
    return { Authorization: `Basic ${Buffer.from(`${user}:${token}`).toString("base64")}` };
  }

  /** One API call; a refusal becomes a DnsProviderError with Name.com's message (never the token). */
  private async call<T>(method: string, path: string, json?: unknown): Promise<T> {
    const res = await http<T>(`${NC_API}${path}`, { method, headers: this.authHeader(), json });
    if (res.status >= 200 && res.status < 300) return (res.data && typeof res.data === "object" ? res.data : {}) as T;
    const body = (res.data && typeof res.data === "object" ? res.data : {}) as { message?: string; details?: string };
    const msg = [body.message, body.details].filter(Boolean).join(": ") || res.text.slice(0, 200) || "no details";
    throw new DnsProviderError(`Name.com API error (${res.status}): ${msg.slice(0, 300)}`, errorKind(res.status, msg), res.status);
  }

  async verify(): Promise<VerifyResult> {
    try {
      // one authenticated read; the account is the username the token was accepted with
      await this.call("GET", "/domains?perPage=1");
      return { ok: true, identity: (this.creds.username ?? "").trim() };
    } catch (e) {
      return { ok: false, error: (e as Error).message };
    }
  }

  async findZone(domain: string): Promise<DnsZone | null> {
    let refused: DnsProviderError | null = null;
    for (const candidate of zoneCandidates(domain)) {
      let d: NcDomain;
      try {
        d = await this.call<NcDomain>("GET", `/domains/${encodeURIComponent(candidate)}`);
      } catch (e) {
        if (!(e instanceof DnsProviderError)) throw e;
        // a name that is not a domain in this account: try the next one up
        if (e.kind === "not_found" || e.kind === "invalid") continue;
        // 403 can mean "not yours" for one name; only an answer of no for every name is a key problem
        if (e.status === 403) {
          refused = e;
          continue;
        }
        throw e;
      }
      const nameServers = (d.nameservers ?? []).map(normName).filter(Boolean);
      return { id: candidate, name: candidate, status: nsStatus(nameServers), nameServers };
    }
    if (refused) throw refused;
    return null;
  }

  async listRecords(zone: DnsZone, filter?: { type?: DnsRecordType; name?: string }): Promise<DnsRecord[]> {
    const want = filter?.name ? normName(filter.name) : undefined;
    const out: DnsRecord[] = [];
    for (let page = 1; page <= MAX_PAGES; page++) {
      const r = await this.call<{ records?: NcRecord[]; nextPage?: number }>(
        "GET",
        `/domains/${encodeURIComponent(zone.id)}/records?perPage=${PER_PAGE}&page=${page}`,
      );
      for (const x of r.records ?? []) {
        const rec = toRecord(x, zone.id);
        if (!rec) continue;
        if (filter?.type && rec.type !== filter.type) continue;
        if (want && rec.name !== want) continue;
        out.push(rec);
      }
      if (!r.nextPage || r.nextPage <= page) break;
    }
    return out;
  }

  async createRecord(zone: DnsZone, record: NewDnsRecord): Promise<string> {
    const minTtl = providerInfo("namecom").minTtl;
    const host = relativeName(record.name, zone.id);
    const body: Record<string, unknown> = {
      host: host === "@" ? "" : host,
      type: record.type,
      // sent bare: Name.com stores the TXT text as given
      answer: record.type === "TXT" ? unquoteTxt(record.content) : record.content,
      ttl: Math.max(record.ttl ?? minTtl, minTtl),
    };
    if (record.type === "MX" || record.type === "SRV") body.priority = record.priority ?? 10;
    const r = await this.call<NcRecord>("POST", `/domains/${encodeURIComponent(zone.id)}/records`, body);
    if (r.id === undefined || r.id === null || String(r.id) === "") {
      throw new DnsProviderError("Name.com created the record but returned no id.", "other");
    }
    return String(r.id);
  }

  async deleteRecord(zone: DnsZone, recordId: string): Promise<void> {
    await this.call("DELETE", `/domains/${encodeURIComponent(zone.id)}/records/${encodeURIComponent(recordId)}`);
  }
}

function errorKind(status: number, msg: string): DnsProviderError["kind"] {
  // Name.com refuses a second identical record with 400/409 "Duplicate Record"
  if (/duplicate|already exists/i.test(msg)) return "duplicate";
  return kindForStatus(status);
}

/** Name.com's own DNS answers on nsXxxx.name.com; anything else means the records here are not live. */
function nsStatus(nameServers: string[]): DnsZone["status"] {
  if (nameServers.length === 0) return "unknown";
  return nameServers.some((n) => /(^|\.)name\.com$/.test(n)) ? "active" : "external_ns";
}

function toRecord(x: NcRecord, zone: string): DnsRecord | null {
  const type = String(x.type ?? "").toUpperCase() as DnsRecordType;
  if (!RECORD_TYPES.has(type) || x.id === undefined || x.id === null) return null;
  const answer = String(x.answer ?? "");
  return {
    id: String(x.id),
    type,
    name: x.fqdn ? normName(x.fqdn) : fullName(x.host, zone),
    content: type === "TXT" ? unquoteTxt(answer) : ["CNAME", "MX", "NS"].includes(type) ? normName(answer) : answer,
    ttl: typeof x.ttl === "number" ? x.ttl : undefined,
    priority: typeof x.priority === "number" && (type === "MX" || type === "SRV") ? x.priority : undefined,
  };
}
