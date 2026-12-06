import { logger } from "../logger.js";
import { loadActiveDnsAccounts, loadDnsAccount, type LoadedDnsAccount } from "./accounts.js";
import { dnsAccountRef, describeAccount, type DnsAccountRefData } from "./refs.js";
import { DnsProviderError, type DnsZone } from "./types.js";
import { normName } from "./util.js";

/**
 * Which account holds a domain's zone.
 *
 * Order: `onlyAccountId` (that account alone, no fallback) → `preferAccountId` →
 * every other active account, default first. Across accounts an "active" zone wins over
 * a pending one (a domain can sit as a pending copy in a second account):
 * active > unknown > pending > external_ns, then the more specific zone (a delegated
 * sub-zone over its parent), then the account order. Each account's answer is cached in
 * memory (a zone for 5 minutes, "not here" for 60 seconds; failures are not cached);
 * invalidateDnsCache() clears it.
 * "error" only when no account has the zone AND at least one account could not be asked.
 *
 * `onlyAccountId` naming an account that is gone, turned off, or whose key can't be
 * decrypted gives "error" (with a message saying so), not "not_configured": the domain
 * is tied to that account, and staff must see why nothing is published rather than read
 * that DNS is not set up. Callers fall back to adding the record by hand either way.
 */
export type ResolveResult =
  | { state: "found"; account: LoadedDnsAccount; zone: DnsZone }
  | { state: "missing" }
  | { state: "not_configured" }
  | { state: "error"; error: string; kind?: DnsProviderError["kind"] };

const FOUND_TTL_MS = 5 * 60_000;
const MISSING_TTL_MS = 60_000;
/** one account's whole zone search (several label lookups) */
const ACCOUNT_TIMEOUT_MS = 45_000;
/** the staff lookup answers sooner: a slow account shows as an error */
const LOOKUP_TIMEOUT_MS = 20_000;
const PARALLEL = 4;

const RANK: Record<DnsZone["status"], number> = { active: 0, unknown: 1, pending: 2, external_ns: 3 };

/** `${accountId}|${domain}` → that account's answer */
const cache = new Map<string, { zone: DnsZone | null; expires: number }>();

type Answer = { account: LoadedDnsAccount; zone: DnsZone | null } | { account: LoadedDnsAccount; error: DnsProviderError | Error };

async function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const t = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new DnsProviderError(`${what} did not answer within ${Math.round(ms / 1000)} seconds`, "unavailable")), ms);
  });
  try {
    return await Promise.race([p, t]);
  } finally {
    clearTimeout(timer);
  }
}

/** One account's answer for `domain` (normalized), from the cache when fresh. */
async function ask(account: LoadedDnsAccount, domain: string, opts: { fresh?: boolean; timeoutMs?: number } = {}): Promise<Answer> {
  const key = `${account.id}|${domain}`;
  const hit = cache.get(key);
  if (!opts.fresh && hit && hit.expires > Date.now()) return { account, zone: hit.zone };
  try {
    const zone = await withTimeout(account.adapter.findZone(domain), opts.timeoutMs ?? ACCOUNT_TIMEOUT_MS, describeAccount(account));
    cache.set(key, { zone, expires: Date.now() + (zone ? FOUND_TTL_MS : MISSING_TTL_MS) });
    return { account, zone };
  } catch (e) {
    return { account, error: e as Error };
  }
}

/** Run `fn` over `items`, at most `limit` at a time, keeping the order of the results. */
async function mapLimit<T, R>(items: T[], limit: number, fn: (x: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

function errorText(a: LoadedDnsAccount, e: Error): string {
  return `${describeAccount(a)}: ${e.message}`;
}

function errorKind(e: Error): DnsProviderError["kind"] | undefined {
  return e instanceof DnsProviderError ? e.kind : undefined;
}

/**
 * The best zone among the answers (they are in account order), or the outcome without
 * one. An error that follows "not here" from other accounts says so, so staff don't read
 * it as the failing account refusing this domain's record.
 */
function pick(answers: Answer[], domain: string): ResolveResult {
  let best: { account: LoadedDnsAccount; zone: DnsZone; order: number } | null = null;
  answers.forEach((a, order) => {
    if (!("zone" in a) || !a.zone) return;
    const z = a.zone;
    if (
      !best ||
      RANK[z.status] < RANK[best.zone.status] ||
      (RANK[z.status] === RANK[best.zone.status] && z.name.length > best.zone.name.length)
    ) {
      best = { account: a.account, zone: z, order };
    }
  });
  if (best) {
    const b = best as { account: LoadedDnsAccount; zone: DnsZone };
    return { state: "found", account: b.account, zone: b.zone };
  }
  const failed = answers.filter((a): a is Extract<Answer, { error: Error }> => "error" in a);
  if (failed.length > 0) {
    const errors = failed.map((f) => errorText(f.account, f.error)).join("; ");
    const answered = answers.length - failed.length;
    return {
      state: "error",
      error:
        answered > 0
          ? `${domain}'s DNS zone is in none of the DNS accounts that answered, and ${failed.length === 1 ? "one" : failed.length} could not be asked: ${errors}`
          : errors,
      kind: errorKind(failed[0]!.error),
    };
  }
  return { state: "missing" };
}

export async function resolveDnsZone(
  domain: string,
  opts: { preferAccountId?: string | null; onlyAccountId?: string | null } = {},
): Promise<ResolveResult> {
  const d = normName(domain);

  if (opts.onlyAccountId) {
    const account = await loadDnsAccount(opts.onlyAccountId);
    if (!account) {
      return {
        state: "error",
        error: `The DNS account set for ${d} no longer exists or its key can't be read (Settings → DNS accounts).`,
        kind: "not_found",
      };
    }
    if (!account.active) {
      return { state: "error", error: `The DNS account set for ${d}, ${describeAccount(account)}, is turned off (Settings → DNS accounts).`, kind: "invalid" };
    }
    return pick([await ask(account, d)], d);
  }

  const accounts = await loadActiveDnsAccounts();
  if (accounts.length === 0) return { state: "not_configured" };

  const preferred = opts.preferAccountId ? accounts.find((a) => a.id === opts.preferAccountId) : undefined;
  const rest = accounts.filter((a) => a !== preferred);
  const answers: Answer[] = [];
  if (preferred) {
    const first = await ask(preferred, d);
    // nothing outranks a live zone in the preferred account
    if ("zone" in first && first.zone?.status === "active") return { state: "found", account: preferred, zone: first.zone };
    answers.push(first);
  }
  answers.push(...(await mapLimit(rest, PARALLEL, (a) => ask(a, d))));
  const r = pick(answers, d);
  if (r.state === "error") logger.warn({ domain: d, error: r.error }, "dns: no account could be asked for the domain's zone");
  return r;
}

/** Every active account's answer for the domain (for staff: the lookup on the DNS accounts page). */
export async function lookupDomain(domain: string): Promise<{
  domain: string;
  matches: Array<{ account: DnsAccountRefData; zoneName: string; zoneStatus: string }>;
  errors: Array<{ account: DnsAccountRefData; error: string }>;
}> {
  const d = normName(domain);
  const accounts = await loadActiveDnsAccounts();
  // asked afresh: staff look after changing something at the provider
  const answers = await Promise.all(accounts.map((a) => ask(a, d, { fresh: true, timeoutMs: LOOKUP_TIMEOUT_MS })));
  const matches: Array<{ account: DnsAccountRefData; zoneName: string; zoneStatus: string; rank: number; order: number }> = [];
  const errors: Array<{ account: DnsAccountRefData; error: string }> = [];
  answers.forEach((a, order) => {
    if ("error" in a) errors.push({ account: dnsAccountRef(a.account), error: a.error.message });
    else if (a.zone) {
      matches.push({ account: dnsAccountRef(a.account), zoneName: a.zone.name, zoneStatus: a.zone.status, rank: RANK[a.zone.status], order });
    }
  });
  matches.sort((x, y) => x.rank - y.rank || y.zoneName.length - x.zoneName.length || x.order - y.order);
  return { domain: d, matches: matches.map(({ account, zoneName, zoneStatus }) => ({ account, zoneName, zoneStatus })), errors };
}

/** Forget cached lookups (call after an account is added, changed or removed). */
export function invalidateDnsCache(): void {
  cache.clear();
}
