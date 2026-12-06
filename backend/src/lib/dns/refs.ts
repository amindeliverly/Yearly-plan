import { providerInfo } from "./catalog.js";
import type { DnsProviderKind } from "./types.js";

/** How an account is named in API answers and messages (never any secret). */
export interface DnsAccountRefData {
  id: string;
  label: string;
  provider: DnsProviderKind;
  providerLabel: string;
}

export function dnsAccountRef(a: { id: string; label: string; provider: string }): DnsAccountRefData {
  const provider = a.provider as DnsProviderKind;
  let providerLabel: string = a.provider;
  try {
    providerLabel = providerInfo(provider).label;
  } catch {
    // unknown kind: keep the raw name
  }
  return { id: a.id, label: a.label, provider, providerLabel };
}

/** "Our Cloudflare (Cloudflare)" — for notes and errors shown to staff. */
export function describeAccount(a: { label: string; providerLabel: string }): string {
  return a.label.toLowerCase().includes(a.providerLabel.toLowerCase()) ? a.label : `${a.label} (${a.providerLabel})`;
}
