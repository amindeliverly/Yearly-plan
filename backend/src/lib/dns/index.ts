import { logger } from "../logger.js";
import { providerInfo } from "./catalog.js";
import { dnsAccountRef, type DnsAccountRefData } from "./refs.js";
import { resolveDnsZone, type ResolveResult } from "./resolve.js";
import { DnsProviderError } from "./types.js";
import { normName, unquoteTxt, withDnsLock } from "./util.js";

/**
 * Provider-agnostic DNS operations the rest of ALMS uses (replaces lib/cloudflare.ts).
 * Today: the google-site-verification TXT records of order domains and of the recycle's
 * sub-domains under System Domains.
 */
export { isDnsConfigured, importSettingsCloudflareAccount, LEGACY_SETTINGS_ACCOUNT_ID } from "./accounts.js";
export { resolveDnsZone, lookupDomain, invalidateDnsCache } from "./resolve.js";
export { dnsAccountRef, describeAccount } from "./refs.js";
export type { DnsAccountRefData } from "./refs.js";

export type ZoneCheck =
  | { state: "active"; zoneName: string; account: DnsAccountRefData }
  | { state: "pending"; zoneName: string; zoneStatus: string; account: DnsAccountRefData }
  | { state: "missing" }
  | { state: "not_configured" }
  | { state: "error"; error: string };

/** TTL of a verification record: short enough to fix fast, never below the provider's minimum. */
const VERIFICATION_TTL = 300;

function resolveError(r: Extract<ResolveResult, { state: "error" }>): DnsProviderError {
  return new DnsProviderError(r.error, r.kind ?? "other");
}

/**
 * Keep the google-site-verification TXT `token` live on `domain` (idempotent). Uses
 * `accountId` when given (that account only), else the account the resolver finds.
 * A zone whose nameservers point elsewhere (external_ns: the registrar holds the domain,
 * another DNS host serves it) counts as no zone: a record written there is never served,
 * so it has to be added by hand where the domain's DNS lives.
 * Throws a DnsProviderError when the provider refuses. `legacy`: the account is the
 * in-memory one made from the Settings key, whose id names no row (never store it).
 */
export async function ensureGoogleVerificationTxt(
  domain: string,
  token: string,
  opts: { accountId?: string | null } = {},
): Promise<{ ok: true; account: DnsAccountRefData; created: boolean; legacy?: boolean } | { ok: false; reason: "not_configured" | "no_zone" }> {
  const d = normName(domain);
  const value = token.trim();
  if (!value) throw new DnsProviderError(`No verification token for ${d}.`, "invalid");
  const r = await resolveDnsZone(d, { onlyAccountId: opts.accountId ?? null });
  if (r.state === "not_configured") return { ok: false, reason: "not_configured" };
  if (r.state === "missing") {
    logger.warn({ domain: d }, "dns: no DNS account holds the domain's zone; the verification TXT can't be added");
    return { ok: false, reason: "no_zone" };
  }
  if (r.state === "error") throw resolveError(r);
  const { account, zone } = r;
  if (zone.status === "external_ns") {
    logger.warn(
      { domain: d, dnsAccountId: account.id, zone: zone.name, nameServers: zone.nameServers },
      "dns: the account holds the domain but its nameservers point elsewhere; the verification TXT can't be added there",
    );
    return { ok: false, reason: "no_zone" };
  }
  const ttl = Math.max(providerInfo(account.provider).minTtl, VERIFICATION_TTL);
  // created: this call added the record (false: it was there already)
  const created = await withDnsLock(`${account.id}:${d}`, async () => {
    const existing = await account.adapter.listRecords(zone, { type: "TXT", name: d });
    if (existing.some((x) => unquoteTxt(x.content) === value)) return false;
    try {
      await account.adapter.createRecord(zone, { type: "TXT", name: d, content: value, ttl });
      logger.info({ domain: d, dnsAccountId: account.id }, "dns: verification TXT added");
      return true;
    } catch (e) {
      // added meanwhile (another process, or the listing lagged): the record is there
      if (e instanceof DnsProviderError && e.kind === "duplicate") return false;
      throw e;
    }
  });
  return { ok: true, account: dnsAccountRef(account), created, ...(account.legacy ? { legacy: true } : {}) };
}

/**
 * Remove only the TXT equal to `token` (never other verification records), through
 * `accountId` when given, else the account the resolver finds. No zone (an external_ns
 * one included: nothing is ever written there), or no DNS account at all: nothing to
 * do. Throws a DnsProviderError when the provider refuses.
 */
export async function removeGoogleVerificationTxt(domain: string, opts: { token: string; accountId?: string | null }): Promise<void> {
  const d = normName(domain);
  const value = (opts.token ?? "").trim();
  // without a token nothing can be told apart: never delete blindly
  if (!value) return;
  const r = await resolveDnsZone(d, { onlyAccountId: opts.accountId ?? null });
  if (r.state === "not_configured" || r.state === "missing") return;
  if (r.state === "error") throw resolveError(r);
  const { account, zone } = r;
  if (zone.status === "external_ns") return;
  await withDnsLock(`${account.id}:${d}`, async () => {
    const matches = (await account.adapter.listRecords(zone, { type: "TXT", name: d })).filter((x) => unquoteTxt(x.content) === value);
    let failure: Error | null = null;
    for (const rec of matches) {
      try {
        await account.adapter.deleteRecord(zone, rec.id);
      } catch (e) {
        // gone already is what we want
        if (e instanceof DnsProviderError && e.kind === "not_found") continue;
        failure ??= e as Error;
      }
    }
    if (failure) throw failure;
    if (matches.length > 0) logger.info({ domain: d, dnsAccountId: account.id, removed: matches.length }, "dns: verification TXT removed");
  });
}

/** Which account holds the zone of `domain` (or the zone above it), and is it live? */
export async function checkZone(domain: string): Promise<ZoneCheck> {
  let r: ResolveResult;
  try {
    r = await resolveDnsZone(domain);
  } catch (e) {
    return { state: "error", error: (e as Error).message };
  }
  if (r.state === "found") {
    const account = dnsAccountRef(r.account);
    // only a zone known to be served counts as live; "unknown" is not proof
    if (r.zone.status === "active") return { state: "active", zoneName: r.zone.name, account };
    return { state: "pending", zoneName: r.zone.name, zoneStatus: r.zone.status, account };
  }
  if (r.state === "error") return { state: "error", error: r.error };
  return { state: r.state };
}
