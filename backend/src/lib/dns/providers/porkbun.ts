import { providerInfo } from "../catalog.js";
import type { DnsCredentials, DnsProvider, DnsRecord, DnsRecordType, DnsZone, NewDnsRecord, VerifyResult } from "../types.js";
import { DnsProviderError } from "../types.js";
import { http, kindForStatus, normName, relativeName, unquoteTxt, withDnsLock, zoneCandidates, type HttpResult } from "../util.js";

/**
 * Porkbun (JSON API v3, https://porkbun.com/api/json/v3/documentation). A registrar that
 * hosts DNS: the zone is the registered domain. Every call is a POST to
 * api.porkbun.com/api/json/v3/... whose JSON body carries apikey + secretapikey.
 *
 * Records have numeric ids and are written one at a time (dns/create, dns/delete), so a
 * write never touches another record. Names come back fully qualified ("www.example.com")
 * but are sent relative ("www", "" for the apex). The create runs under
 * withDnsLock("porkbun:<zone>") only so two jobs can't add the same value twice.
 *
 * Each domain has its own "API Access" switch (off by default); with it off the record
 * calls fail with "Domain is not opted in to API access". Errors are {status:"ERROR",
 * message} with HTTP 400 for most failures. Porkbun does not publish its rate limits;
 * it answers 429 or 503 when a key calls too fast.
 */

const BASE = "https://api.porkbun.com/api/json/v3";
const MAX_TTL = 604_800;
const LISTED = new Set<string>(["A", "AAAA", "CNAME", "MX", "TXT", "NS", "SRV", "CAA"]);
const WRITABLE = new Set<string>(["A", "AAAA", "CNAME", "MX", "TXT", "NS"]);

interface PbAnswer {
  status?: string;
  message?: string;
  credentialsValid?: boolean;
  yourIp?: string;
  ns?: string[];
  id?: number | string;
  records?: PbRecord[];
}

interface PbRecord {
  id?: string | number;
  name?: string;
  type?: string;
  content?: string;
  ttl?: string | number;
  prio?: string | number | null;
}

function normContent(type: string, v: string): string {
  if (type === "TXT") return unquoteTxt(v);
  if (type === "CNAME" || type === "MX" || type === "NS") return normName(v);
  return v.trim();
}

function clampTtl(ttl: number | undefined, min: number): number {
  const t = typeof ttl === "number" && Number.isFinite(ttl) ? Math.round(ttl) : 3600;
  return Math.min(MAX_TTL, Math.max(min, t));
}

const OPT_IN = /opted in|api access/i;

export class PorkbunProvider implements DnsProvider {
  readonly kind = "porkbun" as const;
  private readonly key: string;
  private readonly secret: string;

  constructor(private readonly creds: DnsCredentials) {
    this.key = (creds.apiKey ?? "").trim();
    this.secret = (creds.secretApiKey ?? "").trim();
  }

  async verify(): Promise<VerifyResult> {
    try {
      // ping checks the keys and names no account; it returns the caller's IP
      const data = await this.call("/ping");
      if (data.credentialsValid === false) return { ok: false, error: "Porkbun rejected the API key or secret" };
      return { ok: true };
    } catch (e) {
      return { ok: false, error: this.clean((e as Error).message ?? String(e)) };
    }
  }

  async findZone(domain: string): Promise<DnsZone | null> {
    for (const cand of zoneCandidates(domain)) {
      let data: PbAnswer;
      try {
        data = await this.call(`/domain/getNs/${encodeURIComponent(cand)}`);
      } catch (e) {
        if (!(e instanceof DnsProviderError)) throw e;
        if (e.kind === "auth" || e.kind === "rate_limited" || e.kind === "unavailable") throw e;
        // Porkbun says this only about its own domains: the domain is here but closed to the API
        if (OPT_IN.test(e.message)) throw e;
        continue; // not this account's domain (or not a registrable name): try the next one up
      }
      const ns = (Array.isArray(data.ns) ? data.ns : []).map((n) => normName(String(n))).filter(Boolean);
      let status: DnsZone["status"] = "unknown";
      if (ns.length) status = ns.every((n) => n.endsWith(".porkbun.com")) ? "active" : "external_ns";
      return { id: cand, name: cand, status, nameServers: ns };
    }
    return null;
  }

  async listRecords(zone: DnsZone, filter?: { type?: DnsRecordType; name?: string }): Promise<DnsRecord[]> {
    const name = filter?.name ? normName(filter.name) : undefined;
    const data = await this.call(`/dns/retrieve/${encodeURIComponent(zone.name)}`);
    return (Array.isArray(data.records) ? data.records : [])
      .map((r) => this.toRecord(zone, r))
      .filter((r): r is DnsRecord => r !== null)
      .filter((r) => (!filter?.type || r.type === filter.type) && (!name || r.name === name));
  }

  async createRecord(zone: DnsZone, record: NewDnsRecord): Promise<string> {
    const type = record.type;
    if (!WRITABLE.has(type)) throw new DnsProviderError(`Porkbun: adding ${type} records is not supported here`, "not_supported");
    const name = normName(record.name);
    const rel = relativeName(name, zone.name);
    const content = type === "TXT" ? unquoteTxt(record.content) : record.content.trim();
    if (!content) throw new DnsProviderError("Porkbun: the record has no content", "invalid");
    const want = normContent(type, content);

    return withDnsLock(`porkbun:${zone.name}`, async () => {
      const same = (await this.listRecords(zone, { type, name })).find((r) => r.content === want);
      if (same) return same.id;
      const body: Record<string, string> = {
        name: rel === "@" ? "" : rel,
        type,
        content,
        ttl: String(clampTtl(record.ttl, providerInfo("porkbun").minTtl)),
      };
      if (type === "MX") body.prio = String(record.priority ?? 10);
      const data = await this.call(`/dns/create/${encodeURIComponent(zone.name)}`, body);
      const id = data.id === undefined || data.id === null ? "" : String(data.id);
      if (!id) throw new DnsProviderError(`Porkbun added the ${type} record on ${name} but returned no id`, "other");
      return id;
    });
  }

  async deleteRecord(zone: DnsZone, recordId: string): Promise<void> {
    if (!/^\d+$/.test(recordId)) throw new DnsProviderError("Porkbun: not a Porkbun record id", "invalid");
    // deletes exactly this record id; nothing else changes
    await this.call(`/dns/delete/${encodeURIComponent(zone.name)}/${recordId}`);
  }

  // ── internals ───────────────────────────────────────────────────────────

  private async call(path: string, body: Record<string, string> = {}): Promise<PbAnswer> {
    if (!this.key || !this.secret) throw new DnsProviderError("Porkbun: the API key and the secret API key are both required", "auth");
    const res = await http<PbAnswer>(`${BASE}${path}`, { method: "POST", json: { ...body, apikey: this.key, secretapikey: this.secret } });
    const data = res.data && typeof res.data === "object" ? res.data : ({} as PbAnswer);
    if (res.status === 200 && String(data.status ?? "").toUpperCase() === "SUCCESS") return data;
    throw this.fail(res, data);
  }

  private fail(res: HttpResult, data: PbAnswer): DnsProviderError {
    const text = data.message || (typeof res.data === "string" ? res.data.slice(0, 200) : "") || `HTTP ${res.status}`;
    let kind = kindForStatus(res.status);
    let msg = `Porkbun: ${text}`;
    if (res.status === 429 || /rate limit|too many/i.test(text)) {
      kind = "rate_limited";
    } else if (res.status === 401 || res.status === 403 || /invalid (api )?key|api ?key|secret|authenticat|unauthori[sz]ed/i.test(text)) {
      if (!OPT_IN.test(text)) {
        kind = "auth";
        msg = `Porkbun rejected the API key or secret: ${text}`;
      }
    }
    if (OPT_IN.test(text)) {
      // a switch on the domain, not a bad key
      kind = "invalid";
      msg = `Porkbun: ${text} Turn on “API Access” for the domain in Porkbun › Domain Management.`;
    } else if (kind === "invalid" && /not found|invalid (domain|record)|doesn'?t exist|does not exist|not in your account/i.test(text)) {
      kind = "not_found";
    }
    return new DnsProviderError(this.clean(msg), kind, res.status);
  }

  private toRecord(zone: DnsZone, r: PbRecord): DnsRecord | null {
    const type = String(r.type ?? "").toUpperCase();
    if (!LISTED.has(type) || r.id === undefined || r.id === null) return null;
    // retrieve gives full names; an empty name is the apex
    const name = normName(String(r.name ?? "")) || zone.name;
    const content = normContent(type, String(r.content ?? ""));
    const out: DnsRecord = { id: String(r.id), type: type as DnsRecordType, name, content };
    const ttl = Number(r.ttl);
    if (Number.isFinite(ttl) && ttl > 0) out.ttl = ttl;
    const prio = Number(r.prio);
    if ((type === "MX" || type === "SRV") && r.prio !== null && r.prio !== "" && Number.isFinite(prio)) out.priority = prio;
    return out;
  }

  /** Never let a secret into a message, whatever the API echoed. */
  private clean(msg: string): string {
    let m = msg;
    for (const s of [this.key, this.secret]) if (s.length >= 4) m = m.split(s).join("***");
    return m.slice(0, 400);
  }
}
