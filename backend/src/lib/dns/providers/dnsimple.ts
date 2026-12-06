import type { DnsCredentials, DnsProvider, DnsRecord, DnsRecordType, DnsZone, NewDnsRecord, VerifyResult } from "../types.js";
import { DnsProviderError } from "../types.js";
import { providerInfo } from "../catalog.js";
import { fullName, http, kindForStatus, normName, relativeName, unquoteTxt, zoneCandidates } from "../util.js";

const DS_API = "https://api.dnsimple.com/v2";
const RECORD_TYPES = new Set<DnsRecordType>(["A", "AAAA", "CNAME", "MX", "TXT", "NS", "SRV", "CAA"]);
// per_page tops out at 100; a zone with more pages than this is not one of ours
const PER_PAGE = 100;
const MAX_PAGES = 50;

interface DsAccount {
  id?: number | string;
  email?: string;
}

interface DsWhoami {
  account?: DsAccount | null;
  user?: { id?: number; email?: string } | null;
}

interface DsZone {
  id?: number;
  name?: string;
  active?: boolean;
}

interface DsRecord {
  id?: number | string;
  name?: string;
  content?: string;
  ttl?: number;
  priority?: number | null;
  type?: string;
  system_record?: boolean;
}

interface DsEnvelope<T> {
  data?: T;
  pagination?: { current_page?: number; total_pages?: number };
  message?: string;
  errors?: Record<string, string[] | string>;
}

/**
 * DNSimple adapter, API v2 (zone.id === the zone name).
 *
 * Auth: Authorization: Bearer <token>. Every path is under the numeric account id: the
 * saved accountId when given, else the token's own account from GET /whoami (an account
 * token). A user token has no account there; it works when it reaches exactly one
 * account (GET /accounts), else staff must enter the Account ID.
 *
 * Records have ids, so writes are per record and never touch other records. Names are
 * relative ("" = apex). TXT is sent bare (DNSimple adds the quotes) and listed unquoted.
 * Limit: 2,400 requests an hour per token; past that, HTTP 429.
 */
export class DNSimpleProvider implements DnsProvider {
  readonly kind = "dnsimple" as const;
  private resolvedAccountId: string | null = null;
  constructor(private readonly creds: DnsCredentials) {}

  private authHeader(): Record<string, string> {
    const token = (this.creds.token ?? "").trim();
    if (!token) throw new DnsProviderError("The DNSimple access token is missing.", "auth");
    return { Authorization: `Bearer ${token}` };
  }

  /** One API call; a refusal becomes a DnsProviderError with DNSimple's message (never the token). */
  private async call<T>(method: string, path: string, json?: unknown): Promise<DsEnvelope<T>> {
    const res = await http<DsEnvelope<T>>(`${DS_API}${path}`, { method, headers: this.authHeader(), json });
    const body = (res.data && typeof res.data === "object" ? res.data : {}) as DsEnvelope<T>;
    if (res.status >= 200 && res.status < 300) return body;
    const msg = errorMessage(body) || res.text.slice(0, 200) || "no details";
    throw new DnsProviderError(`DNSimple API error (${res.status}): ${msg}`, errorKind(res.status, msg), res.status);
  }

  private async whoami(): Promise<DsWhoami> {
    return (await this.call<DsWhoami>("GET", "/whoami")).data ?? {};
  }

  /** The account every path is under: saved, else found once per adapter. */
  private async account(): Promise<string> {
    const given = (this.creds.accountId ?? "").trim();
    if (given) return given;
    if (this.resolvedAccountId) return this.resolvedAccountId;
    const who = await this.whoami();
    if (who.account?.id !== undefined && who.account?.id !== null) {
      this.resolvedAccountId = String(who.account.id);
      return this.resolvedAccountId;
    }
    const accounts = (await this.call<DsAccount[]>("GET", "/accounts")).data ?? [];
    if (accounts.length === 1 && accounts[0]!.id !== undefined) {
      this.resolvedAccountId = String(accounts[0]!.id);
      return this.resolvedAccountId;
    }
    throw new DnsProviderError(
      accounts.length
        ? `This DNSimple user token reaches ${accounts.length} accounts: enter the Account ID, or use an account token.`
        : "This DNSimple token reaches no account.",
      "invalid",
    );
  }

  async verify(): Promise<VerifyResult> {
    try {
      const given = (this.creds.accountId ?? "").trim();
      const who = await this.whoami();
      if (who.account?.id !== undefined && who.account?.id !== null) {
        if (given && given !== String(who.account.id)) {
          return { ok: false, error: `This DNSimple token belongs to account ${who.account.id}, not ${given}.` };
        }
        this.resolvedAccountId = String(who.account.id);
        return { ok: true, identity: who.account.email || `account ${who.account.id}` };
      }
      if (!who.user) return { ok: false, error: "DNSimple did not say which account this token belongs to." };
      // a user token: it must reach the account it will work in
      const accounts = (await this.call<DsAccount[]>("GET", "/accounts")).data ?? [];
      const ids = accounts.map((a) => String(a.id));
      if (given && !ids.includes(given)) return { ok: false, error: `This DNSimple token can't reach account ${given}.` };
      if (!given && accounts.length !== 1) {
        return {
          ok: false,
          error: accounts.length
            ? `This DNSimple user token reaches ${accounts.length} accounts: enter the Account ID, or use an account token.`
            : "This DNSimple token reaches no account.",
        };
      }
      const acct = given ? accounts.find((a) => String(a.id) === given) : accounts[0];
      return { ok: true, identity: acct?.email || who.user.email || undefined };
    } catch (e) {
      return { ok: false, error: (e as Error).message };
    }
  }

  async findZone(domain: string): Promise<DnsZone | null> {
    const aid = await this.account();
    for (const candidate of zoneCandidates(domain)) {
      let z: DsZone;
      try {
        z = (await this.call<DsZone>("GET", `/${encodeURIComponent(aid)}/zones/${encodeURIComponent(candidate)}`)).data ?? {};
      } catch (e) {
        if (e instanceof DnsProviderError && e.status === 404) continue;
        throw e;
      }
      const name = normName(z.name ?? candidate);
      // DNS service turned off for the zone: DNSimple doesn't answer for it
      if (z.active === false) return { id: name, name, status: "pending" };
      const { status, nameServers } = await this.delegation(aid, name);
      return { id: name, name, status, nameServers };
    }
    return null;
  }

  /**
   * Whether the domain is delegated to DNSimple. Only DNSimple-registered domains can say
   * (registrar delegation); for a domain registered elsewhere the answer is "unknown".
   */
  private async delegation(aid: string, domain: string): Promise<{ status: DnsZone["status"]; nameServers?: string[] }> {
    let ns: string[];
    try {
      const r = await this.call<string[]>("GET", `/${encodeURIComponent(aid)}/registrar/domains/${encodeURIComponent(domain)}/delegation`);
      ns = (Array.isArray(r.data) ? r.data : []).map((n) => normName(String(n))).filter(Boolean);
    } catch (e) {
      if (e instanceof DnsProviderError && (e.kind === "rate_limited" || e.kind === "unavailable")) throw e;
      return { status: "unknown" };
    }
    if (ns.length === 0) return { status: "unknown" };
    // DNSimple's own: ns1.dnsimple.com, ns2.dnsimple-edge.net, ns3.dnsimple.com, ns4.dnsimple-edge.org
    const ours = ns.some((n) => /(^|\.)dnsimple(-edge)?\.(com|net|org)$/.test(n));
    return { status: ours ? "active" : "external_ns", nameServers: ns };
  }

  async listRecords(zone: DnsZone, filter?: { type?: DnsRecordType; name?: string }): Promise<DnsRecord[]> {
    const want = filter?.name ? normName(filter.name) : undefined;
    const apex = normName(zone.id);
    // a name outside the zone has no records here (as Cloudflare answers)
    if (want && want !== apex && !want.endsWith(`.${apex}`)) return [];
    const aid = await this.account();
    const q = new URLSearchParams({ per_page: String(PER_PAGE) });
    if (filter?.type) q.set("type", filter.type);
    // the apex can't be asked for by name (""): it is filtered below instead
    if (want && want !== apex) q.set("name", relativeName(want, zone.id));
    const out: DnsRecord[] = [];
    for (let page = 1; page <= MAX_PAGES; page++) {
      q.set("page", String(page));
      const r = await this.call<DsRecord[]>("GET", `/${encodeURIComponent(aid)}/zones/${encodeURIComponent(zone.id)}/records?${q.toString()}`);
      for (const x of r.data ?? []) {
        const rec = toRecord(x, zone.id);
        if (!rec) continue;
        if (filter?.type && rec.type !== filter.type) continue;
        if (want && rec.name !== want) continue;
        out.push(rec);
      }
      const total = r.pagination?.total_pages;
      if (typeof total !== "number" || page >= total) break;
    }
    return out;
  }

  async createRecord(zone: DnsZone, record: NewDnsRecord): Promise<string> {
    const aid = await this.account();
    const minTtl = providerInfo("dnsimple").minTtl;
    const rel = relativeName(record.name, zone.id);
    const body: Record<string, unknown> = {
      name: rel === "@" ? "" : rel,
      type: record.type,
      content: record.type === "TXT" ? unquoteTxt(record.content) : record.content,
      ttl: Math.max(record.ttl ?? minTtl, minTtl),
    };
    if (record.type === "MX" || record.type === "SRV") body.priority = record.priority ?? 10;
    const r = await this.call<DsRecord>("POST", `/${encodeURIComponent(aid)}/zones/${encodeURIComponent(zone.id)}/records`, body);
    const id = r.data?.id;
    if (id === undefined || id === null || String(id) === "") {
      throw new DnsProviderError("DNSimple created the record but returned no id.", "other");
    }
    return String(id);
  }

  async deleteRecord(zone: DnsZone, recordId: string): Promise<void> {
    const aid = await this.account();
    await this.call("DELETE", `/${encodeURIComponent(aid)}/zones/${encodeURIComponent(zone.id)}/records/${encodeURIComponent(recordId)}`);
  }
}

function errorMessage(body: DsEnvelope<unknown>): string {
  const parts: string[] = [];
  if (body.message) parts.push(body.message);
  for (const [field, v] of Object.entries(body.errors ?? {})) parts.push(`${field}: ${Array.isArray(v) ? v.join(", ") : String(v)}`);
  return parts.join("; ").slice(0, 300);
}

function errorKind(status: number, msg: string): DnsProviderError["kind"] {
  if (/already exists|duplicate/i.test(msg)) return "duplicate";
  // 402: the account's plan doesn't include this
  if (status === 402) return "not_supported";
  return kindForStatus(status);
}

function toRecord(x: DsRecord, zone: string): DnsRecord | null {
  const type = String(x.type ?? "").toUpperCase() as DnsRecordType;
  if (!RECORD_TYPES.has(type) || x.id === undefined || x.id === null) return null;
  const content = String(x.content ?? "");
  return {
    id: String(x.id),
    type,
    name: fullName(x.name, zone),
    content: type === "TXT" ? unquoteTxt(content) : ["CNAME", "MX", "NS"].includes(type) ? normName(content) : content,
    ttl: typeof x.ttl === "number" ? x.ttl : undefined,
    priority: typeof x.priority === "number" && (type === "MX" || type === "SRV") ? x.priority : undefined,
  };
}
