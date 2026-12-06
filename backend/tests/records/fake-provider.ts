// An in-memory DnsProvider for the records tests (no network): one zone, its records, every
// call logged, and switches to make a create or delete fail or hide a record from listings.
import type { LoadedDnsAccount } from "../../src/lib/dns/accounts";
import { dnsAccountRef } from "../../src/lib/dns/refs";
import { DnsProviderError, type DnsProvider, type DnsProviderKind, type DnsRecord, type DnsRecordType, type DnsZone, type NewDnsRecord } from "../../src/lib/dns/types";
import { normName } from "../../src/lib/dns/util";

export class MemProvider implements DnsProvider {
  records: DnsRecord[] = [];
  calls: string[] = [];
  /** make a create fail (return the error to throw) */
  failCreate: ((r: NewDnsRecord) => Error | null) | null = null;
  failDelete: ((r: DnsRecord) => Error | null) | null = null;
  /** created records left out of listings (a provider whose listing lags or misses them) */
  hideCreated = false;
  private hidden = new Set<string>();
  private seq = 0;

  constructor(
    readonly kind: DnsProviderKind,
    readonly zone: DnsZone,
  ) {}

  add(type: DnsRecordType, name: string, content: string, priority?: number, ttl = 3600): DnsRecord {
    const r: DnsRecord = { id: `r${++this.seq}`, type, name: normName(name), content, ttl, ...(priority !== undefined ? { priority } : {}) };
    this.records.push(r);
    return r;
  }

  of(type: DnsRecordType, name: string): DnsRecord[] {
    return this.records.filter((r) => r.type === type && r.name === normName(name));
  }

  writes(): string[] {
    return this.calls.filter((c) => c.startsWith("create") || c.startsWith("delete"));
  }

  async verify() {
    return { ok: true };
  }

  async findZone(domain: string): Promise<DnsZone | null> {
    this.calls.push(`findZone ${domain}`);
    const d = normName(domain);
    return d === this.zone.name || d.endsWith(`.${this.zone.name}`) ? this.zone : null;
  }

  async listRecords(_zone: DnsZone, filter?: { type?: DnsRecordType; name?: string }): Promise<DnsRecord[]> {
    this.calls.push(`list ${filter?.type ?? "*"} ${filter?.name ?? "*"}`);
    return this.records
      .filter((r) => !this.hidden.has(r.id))
      .filter((r) => (!filter?.type || r.type === filter.type) && (!filter?.name || r.name === normName(filter.name)))
      .map((r) => ({ ...r }));
  }

  async createRecord(_zone: DnsZone, rec: NewDnsRecord): Promise<string> {
    this.calls.push(`create ${rec.type} ${rec.name} ${rec.content}${rec.priority !== undefined ? ` ${rec.priority}` : ""} ttl=${rec.ttl}`);
    const err = this.failCreate?.(rec);
    if (err) throw err;
    if (this.records.some((r) => r.type === rec.type && r.name === normName(rec.name) && r.content === rec.content)) {
      throw new DnsProviderError("identical record already exists", "duplicate");
    }
    const r = this.add(rec.type, rec.name, rec.content, rec.priority, rec.ttl);
    if (this.hideCreated) this.hidden.add(r.id);
    return r.id;
  }

  async deleteRecord(_zone: DnsZone, id: string): Promise<void> {
    this.calls.push(`delete ${id}`);
    const r = this.records.find((x) => x.id === id);
    if (!r) throw new DnsProviderError("no such record", "not_found");
    const err = this.failDelete?.(r);
    if (err) throw err;
    this.records = this.records.filter((x) => x.id !== id);
  }
}

/** A loaded account around `p` (what lib/dns/resolve.ts hands the record writers). */
export function memAccount(p: MemProvider, label = "Our GoDaddy"): LoadedDnsAccount {
  return { ...dnsAccountRef({ id: `acct-${p.zone.name}`, label, provider: p.kind }), isDefault: true, active: true, clientId: null, adapter: p };
}
