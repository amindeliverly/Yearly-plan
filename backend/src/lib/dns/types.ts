/**
 * One interface for every DNS provider (Cloudflare, GoDaddy, Namecheap, …). The account
 * chosen for a domain decides which implementation does the work; callers stay
 * provider-agnostic (lib/dns/index.ts).
 *
 * Two kinds of provider share it:
 *   - DNS hosts (Cloudflare): a zone has its own id; records live under it.
 *   - Registrars (GoDaddy, Namecheap, Porkbun, …): the domain itself is the zone
 *     (zone.id === the registered domain).
 *
 * Record names are always FULL names ("example.com", "_dmarc.example.com"), lower case,
 * no trailing dot. Each adapter converts to the provider's own form (relative "@",
 * host-only, …). TXT content is the bare value with no surrounding quotes; an adapter
 * adds quotes only if its API needs them, and strips them when listing.
 */

export const DNS_PROVIDER_KINDS = [
  "cloudflare",
  "godaddy",
  "namecheap",
  "porkbun",
  "spaceship",
  "dynadot",
  "namesilo",
  "namecom",
  "gandi",
  "dnsimple",
] as const;

export type DnsProviderKind = (typeof DNS_PROVIDER_KINDS)[number];

export function isDnsProviderKind(v: string): v is DnsProviderKind {
  return (DNS_PROVIDER_KINDS as readonly string[]).includes(v);
}

export type DnsRecordType = "A" | "AAAA" | "CNAME" | "MX" | "TXT" | "NS" | "SRV" | "CAA";

export interface DnsZone {
  /** Cloudflare: the zone id. Registrars: the registered domain. */
  id: string;
  /** the zone's domain name, e.g. "example.com" */
  name: string;
  /**
   * One of:
   * - "active": this provider's nameservers serve the domain, so records written here are live;
   * - "pending": the zone exists but isn't serving yet (e.g. Cloudflare waiting for nameservers);
   * - "external_ns": the registrar holds the domain but its nameservers point elsewhere,
   *   so records written here have no effect;
   * - "unknown": the API can't tell.
   * The resolver prefers active > unknown > pending > external_ns.
   */
  status: "active" | "pending" | "external_ns" | "unknown";
  nameServers?: string[];
}

export interface DnsRecord {
  /** provider record id; synthetic (stable for the same record) where the API has none */
  id: string;
  type: DnsRecordType;
  /** full name, lower case, no trailing dot */
  name: string;
  /** bare value (TXT without quotes; MX/CNAME target without trailing dot) */
  content: string;
  ttl?: number;
  priority?: number;
}

export interface NewDnsRecord {
  type: DnsRecordType;
  /** full name, lower case */
  name: string;
  content: string;
  /** seconds; the adapter raises it to the provider's minimum */
  ttl?: number;
  /** MX / SRV */
  priority?: number;
}

export interface VerifyResult {
  ok: boolean;
  /** who the key belongs to, for the account's hint (an email, an account name) */
  identity?: string;
  error?: string;
}

export interface DnsProvider {
  readonly kind: DnsProviderKind;
  /** Check the credentials with one cheap read. Never throws. */
  verify(): Promise<VerifyResult>;
  /**
   * The zone that holds `domain` (walks up the labels for a sub-domain). Null when the
   * account has no such zone/domain. Throws DnsProviderError on an API failure.
   */
  findZone(domain: string): Promise<DnsZone | null>;
  /** Records in the zone, optionally filtered (type, full name). */
  listRecords(zone: DnsZone, filter?: { type?: DnsRecordType; name?: string }): Promise<DnsRecord[]>;
  /** Create one record and return its id. Must not remove or change any other record. */
  createRecord(zone: DnsZone, record: NewDnsRecord): Promise<string>;
  /** Delete one record by id. Must not remove any other record (even one of the same name and type). */
  deleteRecord(zone: DnsZone, recordId: string): Promise<void>;
}

/** An API failure. `kind` lets callers decide without matching message text. */
export class DnsProviderError extends Error {
  constructor(
    message: string,
    readonly kind: "auth" | "not_found" | "duplicate" | "rate_limited" | "not_supported" | "invalid" | "unavailable" | "other" = "other",
    readonly status?: number,
  ) {
    super(message);
    this.name = "DnsProviderError";
  }
}

/** Credentials as saved (encrypted) on a DnsAccount: the field keys of lib/dns/catalog.ts. */
export type DnsCredentials = Record<string, string>;
