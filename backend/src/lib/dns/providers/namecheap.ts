import { providerInfo } from "../catalog.js";
import type { DnsCredentials, DnsProvider, DnsRecord, DnsRecordType, DnsZone, NewDnsRecord, VerifyResult } from "../types.js";
import { DnsProviderError } from "../types.js";
import { fullName, http, kindForStatus, normName, relativeName, unquoteTxt, withDnsLock, zoneCandidates } from "../util.js";

/**
 * Namecheap (XML API, https://www.namecheap.com/support/api/intro/). A registrar: the zone
 * is the registered domain, passed to DNS commands split into SLD + TLD.
 *
 * Every call carries ApiUser, ApiKey, UserName and ClientIp. Namecheap only answers calls
 * from an IP on the account's whitelist, and ClientIp must be that IPv4: it is a
 * credential field here (no outside "what is my IP" lookup).
 *
 * The domain's records can only be written whole: domains.dns.setHosts replaces the full
 * host list and deletes any host it does not name. So create and delete both read the
 * list (getHosts), change one entry, write every host back as read (EmailType echoed so
 * the mail setting stays), all under withDnsLock("namecheap:<zone>"), then re-read to
 * confirm the change and that every other host is still there. Host ids change on each
 * write, so a record is named "TYPE|full.name|content" (TXT unquoted).
 *
 * Errors come back as HTTP 200 with Status="ERROR" and numbered <Error>s: 1xxxxxx are
 * key/user/IP problems, 2xxxxxx bad parameters (2019166 / 2016166: not this account's
 * domain), 500000 "Too many requests". Namecheap throttles per user per minute, hour and
 * day (its FAQ: about 50 a minute, 700 an hour, 8,000 a day).
 */

const BASE = "https://api.namecheap.com/xml.response";
const MAX_TTL = 60_000;
const LISTED = new Set<string>(["A", "AAAA", "CNAME", "MX", "TXT", "NS", "SRV", "CAA"]);
const WRITABLE = new Set<string>(["A", "AAAA", "CNAME", "MX", "TXT", "NS"]);
/** setHosts accepts these; getHosts can also report NONE, which we then leave unset */
const EMAIL_TYPES = new Set(["MX", "MXE", "FWD", "OX", "GMAIL"]);
const IPV4 = /^(25[0-5]|2[0-4]\d|1?\d?\d)(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}$/;

// ── a small XML reader: Namecheap's answers are flat elements with attributes ──

const ATTRS = `((?:\\s+[\\w:.-]+\\s*=\\s*(?:"[^"]*"|'[^']*'))*)`;

function xmlDecode(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (_m, e: string) => {
    const l = e.toLowerCase();
    if (l === "amp") return "&";
    if (l === "lt") return "<";
    if (l === "gt") return ">";
    if (l === "quot") return '"';
    if (l === "apos") return "'";
    const n = l.startsWith("#x") ? parseInt(l.slice(2), 16) : parseInt(l.slice(1), 10);
    return Number.isFinite(n) ? String.fromCodePoint(n) : "";
  });
}

function xmlAttrs(s: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of s.matchAll(/([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) out[m[1]!] = xmlDecode(m[2] ?? m[3] ?? "");
  return out;
}

/** Attributes of the first <tag …> (self-closing or not), or null. */
function firstTag(xml: string, tag: string): Record<string, string> | null {
  const m = new RegExp(`<(?:[\\w-]+:)?${tag}${ATTRS}\\s*/?>`, "i").exec(xml);
  return m ? xmlAttrs(m[1] ?? "") : null;
}

/** Every <tag …/> or <tag …>text</tag>. */
function xmlElements(xml: string, tag: string): Array<{ attrs: Record<string, string>; text: string }> {
  const re = new RegExp(`<(?:[\\w-]+:)?${tag}${ATTRS}\\s*(?:/>|>([\\s\\S]*?)</(?:[\\w-]+:)?${tag}\\s*>)`, "gi");
  return [...xml.matchAll(re)].map((m) => ({ attrs: xmlAttrs(m[1] ?? ""), text: xmlDecode(m[2] ?? "").trim() }));
}

// ── record helpers ──────────────────────────────────────────────────────────

/** A host as setHosts takes it, kept exactly as getHosts gave it. */
interface Host {
  HostName: string;
  RecordType: string;
  Address: string;
  MXPref?: string;
  TTL?: string;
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

function hostFromAttrs(a: Record<string, string>): Host {
  const h: Host = { HostName: a.Name || "@", RecordType: (a.Type ?? "").toUpperCase(), Address: a.Address ?? "" };
  if (a.MXPref) h.MXPref = a.MXPref;
  if (a.TTL) h.TTL = a.TTL;
  return h;
}

/** Same host (any type, URL redirects included) regardless of trailing dots or case. */
function hostKey(zone: string, h: Host): string {
  return `${h.RecordType.toUpperCase()}|${fullName(h.HostName, zone)}|${normContent(h.RecordType.toUpperCase(), h.Address)}`;
}

function splitDomain(domain: string): { SLD: string; TLD: string } {
  const d = normName(domain);
  const i = d.indexOf(".");
  return i < 0 ? { SLD: d, TLD: "" } : { SLD: d.slice(0, i), TLD: d.slice(i + 1) };
}

function errorKind(num: string, text: string): DnsProviderError["kind"] {
  if (num === "500000" || /too many requests/i.test(text)) return "rate_limited";
  if (num === "2019166" || num === "2016166" || num === "4011103" || /domain not found|not associated with your account/i.test(text)) return "not_found";
  if (num.startsWith("1")) return "auth";
  if (num.startsWith("2")) return "invalid";
  return "other";
}

export class NamecheapProvider implements DnsProvider {
  readonly kind = "namecheap" as const;
  private readonly user: string;
  private readonly key: string;
  private readonly clientIp: string;

  constructor(private readonly creds: DnsCredentials) {
    this.user = (creds.username ?? "").trim();
    this.key = (creds.apiKey ?? "").trim();
    this.clientIp = (creds.clientIp ?? "").trim();
  }

  async verify(): Promise<VerifyResult> {
    try {
      await this.call("namecheap.domains.getList", { PageSize: "10", Page: "1" });
      // the API names no owner; the username is the account's name
      return { ok: true, identity: this.user };
    } catch (e) {
      return { ok: false, error: this.clean((e as Error).message ?? String(e)) };
    }
  }

  async findZone(domain: string): Promise<DnsZone | null> {
    for (const cand of zoneCandidates(domain)) {
      let xml: string;
      try {
        xml = await this.call("namecheap.domains.getInfo", { DomainName: cand });
      } catch (e) {
        // not this account's domain (or not a registrable name): try the next one up
        if (e instanceof DnsProviderError && (e.kind === "not_found" || e.kind === "invalid")) continue;
        throw e;
      }
      const dns = firstTag(xml, "DnsDetails") ?? {};
      const ns = xmlElements(xml, "Nameserver")
        .map((e) => normName(e.text))
        .filter(Boolean);
      const using = (dns.IsUsingOurDNS ?? "").toLowerCase();
      const status: DnsZone["status"] = using === "true" ? "active" : using === "false" ? "external_ns" : "unknown";
      return { id: cand, name: cand, status, nameServers: ns };
    }
    return null;
  }

  async listRecords(zone: DnsZone, filter?: { type?: DnsRecordType; name?: string }): Promise<DnsRecord[]> {
    const name = filter?.name ? normName(filter.name) : undefined;
    const { hosts } = await this.readHosts(zone);
    return hosts
      .map((h) => this.toRecord(zone, h))
      .filter((r): r is DnsRecord => r !== null)
      .filter((r) => (!filter?.type || r.type === filter.type) && (!name || r.name === name));
  }

  async createRecord(zone: DnsZone, record: NewDnsRecord): Promise<string> {
    const type = record.type;
    if (!WRITABLE.has(type)) throw new DnsProviderError(`Namecheap: adding ${type} records is not supported here`, "not_supported");
    const name = normName(record.name);
    const rel = relativeName(name, zone.name);
    const content = type === "TXT" ? unquoteTxt(record.content) : record.content.trim();
    if (!content) throw new DnsProviderError("Namecheap: the record has no content", "invalid");
    const id = syntheticId(type, name, normContent(type, content));
    const host: Host = { HostName: rel, RecordType: type, Address: content, TTL: String(clampTtl(record.ttl, providerInfo("namecheap").minTtl)) };
    if (type === "MX") host.MXPref = String(record.priority ?? 10);

    return withDnsLock(`namecheap:${zone.name}`, async () => {
      const cur = await this.readHosts(zone);
      if (cur.hosts.some((h) => this.toRecord(zone, h)?.id === id)) return id;
      // MX hosts only take effect with EmailType=MX; otherwise keep the mail setting as is
      await this.setHosts(zone, [...cur.hosts, host], type === "MX" ? "MX" : cur.emailType);
      const after = await this.readHosts(zone);
      if (!after.hosts.some((h) => this.toRecord(zone, h)?.id === id)) {
        throw new DnsProviderError(`Namecheap accepted the ${type} record on ${name} but it is not there on re-read`, "other");
      }
      this.assertKept(zone, cur.hosts, after.hosts);
      return id;
    });
  }

  async deleteRecord(zone: DnsZone, recordId: string): Promise<void> {
    const target = parseSyntheticId(recordId);
    if (!target) throw new DnsProviderError("Namecheap: not a record id from this adapter", "invalid");
    const id = syntheticId(target.type, target.name, target.content);

    await withDnsLock(`namecheap:${zone.name}`, async () => {
      const cur = await this.readHosts(zone);
      // identical copies are the same DNS record, so all of them go
      const keep = cur.hosts.filter((h) => this.toRecord(zone, h)?.id !== id);
      if (keep.length === cur.hosts.length) throw new DnsProviderError(`Namecheap: the ${target.type} record on ${target.name} is not there`, "not_found");
      await this.setHosts(zone, keep, cur.emailType);
      const after = await this.readHosts(zone);
      if (after.hosts.some((h) => this.toRecord(zone, h)?.id === id)) {
        throw new DnsProviderError(`Namecheap still lists the ${target.type} record on ${target.name} after removing it`, "other");
      }
      this.assertKept(zone, keep, after.hosts);
    });
  }

  // ── internals ───────────────────────────────────────────────────────────

  private async call(command: string, params: Record<string, string>, post = false): Promise<string> {
    if (!this.user || !this.key) throw new DnsProviderError("Namecheap: the username and the API key are both required", "auth");
    if (!IPV4.test(this.clientIp)) {
      throw new DnsProviderError("Namecheap: enter our server's public IPv4 address (the one whitelisted in Namecheap) as the account's “Whitelisted server IP”", "auth");
    }
    const q = new URLSearchParams({ ApiUser: this.user, ApiKey: this.key, UserName: this.user, ClientIp: this.clientIp, Command: command, ...params });
    const headers = { Accept: "application/xml" };
    // setHosts can be long: POST it (as Namecheap advises); reads go as GET
    const res = post
      ? await http(BASE, { method: "POST", body: q.toString(), headers: { ...headers, "Content-Type": "application/x-www-form-urlencoded" }, timeoutMs: 40_000 })
      : await http(`${BASE}?${q.toString()}`, { headers, timeoutMs: 40_000 });
    if (res.status === 429) throw new DnsProviderError("Namecheap rate limit hit; try again in a minute", "rate_limited", 429);
    const xml = res.text;
    const api = firstTag(xml, "ApiResponse");
    if (!api) {
      const kind = res.status >= 400 ? kindForStatus(res.status) : "other";
      throw new DnsProviderError(`Namecheap ${command}: unexpected answer (HTTP ${res.status})`, kind, res.status);
    }
    if ((api.Status ?? "").toUpperCase() === "OK") return xml;

    const errs = xmlElements(xml, "Error");
    const num = errs[0]?.attrs.Number ?? "";
    const text = errs.map((e) => e.text).filter(Boolean).join("; ") || "unknown error";
    const kind = errorKind(num, text);
    let msg = `Namecheap: ${text}${num ? ` (error ${num})` : ""}`;
    if (kind === "auth" && /\bip\b/i.test(text)) {
      msg += `. Whitelist ${this.clientIp} in Namecheap › Profile › Tools › API Access, or enter the address that is whitelisted as this account's “Whitelisted server IP”.`;
    }
    throw new DnsProviderError(this.clean(msg), kind, res.status);
  }

  private async readHosts(zone: DnsZone): Promise<{ hosts: Host[]; emailType: string; usingOurDns: boolean | null }> {
    const xml = await this.call("namecheap.domains.dns.getHosts", splitDomain(zone.name));
    const head = firstTag(xml, "DomainDNSGetHostsResult") ?? {};
    const using = (head.IsUsingOurDNS ?? "").toLowerCase();
    const usingOurDns = using === "true" ? true : using === "false" ? false : null;
    if (usingOurDns === false) {
      throw new DnsProviderError(`Namecheap: ${zone.name} does not use Namecheap DNS, so its host records can't be read or changed here`, "invalid");
    }
    const hosts = xmlElements(xml, "host").map((e) => hostFromAttrs(e.attrs)).filter((h) => h.RecordType);
    return { hosts, emailType: (head.EmailType ?? "").toUpperCase(), usingOurDns };
  }

  private async setHosts(zone: DnsZone, hosts: Host[], emailType: string): Promise<void> {
    const p: Record<string, string> = { ...splitDomain(zone.name) };
    hosts.forEach((h, i) => {
      const n = i + 1;
      p[`HostName${n}`] = h.HostName;
      p[`RecordType${n}`] = h.RecordType;
      p[`Address${n}`] = h.Address;
      if (h.MXPref) p[`MXPref${n}`] = h.MXPref;
      if (h.TTL) p[`TTL${n}`] = h.TTL;
    });
    if (EMAIL_TYPES.has(emailType)) p.EmailType = emailType;
    const xml = await this.call("namecheap.domains.dns.setHosts", p, true);
    const r = firstTag(xml, "DomainDNSSetHostsResult");
    if (r && (r.IsSuccess ?? "").toLowerCase() === "false") throw new DnsProviderError(`Namecheap did not save the host list of ${zone.name}`, "other");
  }

  /** Every host we meant to keep must still be there after a write. */
  private assertKept(zone: DnsZone, expected: Host[], actual: Host[]): void {
    const have = new Set(actual.map((h) => hostKey(zone.name, h)));
    const lost = expected.filter((h) => !have.has(hostKey(zone.name, h)));
    if (lost.length) {
      throw new DnsProviderError(`Namecheap: ${lost.length} other host record(s) of ${zone.name} are gone after the change; check the domain in Namecheap`, "other");
    }
  }

  private toRecord(zone: DnsZone, h: Host): DnsRecord | null {
    const type = h.RecordType.toUpperCase();
    if (!LISTED.has(type)) return null; // URL / URL301 / FRAME / MXE / ALIAS: Namecheap-only, kept on rewrite
    const name = fullName(h.HostName, zone.name);
    const content = normContent(type, h.Address);
    const out: DnsRecord = { id: syntheticId(type, name, content), type: type as DnsRecordType, name, content };
    const ttl = Number(h.TTL);
    if (Number.isFinite(ttl) && ttl > 0) out.ttl = ttl;
    const pref = Number(h.MXPref);
    if (type === "MX" && Number.isFinite(pref)) out.priority = pref;
    return out;
  }

  /** Never let a secret into a message, whatever the API echoed. */
  private clean(msg: string): string {
    return this.key.length >= 4 ? msg.split(this.key).join("***").slice(0, 400) : msg.slice(0, 400);
  }
}
