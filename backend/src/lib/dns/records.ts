import { Resolver } from "node:dns/promises";
import { providerInfo } from "./catalog.js";
import type { LoadedDnsAccount } from "./accounts.js";
import { describeAccount } from "./refs.js";
import { DnsProviderError, type DnsRecord, type DnsZone } from "./types.js";
import { normName, unquoteTxt, withDnsLock } from "./util.js";

/**
 * The records Google mail needs on a domain (MX, SPF, DMARC), planned and written through
 * one resolved DNS account and zone (any provider: only the DnsProvider interface is used).
 *
 * Rules:
 *   - every write runs inside withDnsLock(`${account.id}:${zone.name}`) and is read back;
 *   - nothing else is ever changed: other MX are a conflict for staff (replaceGoogleMx
 *     deletes only the ones listed then), an SPF without Google is merged (its old record
 *     deleted, the merged one created, the old one put back when that fails), two SPF
 *     records are a conflict, an existing DMARC record is left as it is;
 *   - the caller never passes an external_ns zone (records there are not served).
 * Each function returns what it found or did; a provider failure is thrown
 * (DnsProviderError) and becomes the caller's "failed".
 */

export const GOOGLE_MX_HOST = "smtp.google.com";
export const GOOGLE_MX_PRIORITY = 1;
export const GOOGLE_SPF_INCLUDE = "include:_spf.google.com";
export const DEFAULT_SPF = `v=spf1 ${GOOGLE_SPF_INCLUDE} ~all`;

/** Floor for the records written here (the provider's own minimum may be higher). */
const MIN_TTL = 300;
/** SPF allows at most 10 DNS lookups; past that receivers fail it. */
const SPF_LOOKUP_LIMIT = 10;

export type MailRecordState = "added" | "exists" | "conflict" | "failed";

export interface MailRecordResult {
  state: MailRecordState;
  /** the value ALMS wants live (SPF: the merged value; exists: what is there) */
  value: string;
  priority: number | null;
  note: string;
  /** what was there before (a merged SPF, replaced MX, the MX of a conflict); undefined: unchanged */
  previousValue?: string | null;
  /** the provider's id of the record this is about; undefined: unchanged */
  providerRecordId?: string | null;
  /** this call created, changed or deleted a record */
  wrote: boolean;
  /** an SPF merged with the domain's existing one */
  merged?: boolean;
  /** the old SPF was deleted and could not be put back: staff must add it by hand */
  spfLost?: boolean;
  /** replaceGoogleMx: the domain's other MX are no longer the ones listed (nothing changed) */
  changed?: boolean;
}

export interface ZoneTarget {
  account: LoadedDnsAccount;
  zone: DnsZone;
}

export interface WriteOptions {
  /**
   * The id of a record ALMS created on an earlier pass that the provider never listed back.
   * While it is unconfirmed nothing is created again (a provider whose listing misses it
   * would otherwise get a new copy every few minutes).
   */
  unconfirmedId?: string | null;
  /**
   * SPF only: the domain's SPF as it was before ALMS changed it. When the domain has no
   * SPF at all now (the merge's old record was deleted and could not be put back), it is
   * created again merged with Google's include, not replaced by the bare default.
   */
  previousSpf?: string | null;
}

export function recordTtl(account: Pick<LoadedDnsAccount, "provider">): number {
  return Math.max(providerInfo(account.provider).minTtl, MIN_TTL);
}

// ── what counts as what ─────────────────────────────────────────────────────

/** smtp.google.com, or Google's older set (aspmx.l.google.com, alt1-4.aspmx.l.google.com, aspmxN.googlemail.com). */
export function isGoogleMx(host: string): boolean {
  const h = normName(host);
  return (
    h === GOOGLE_MX_HOST ||
    h === "aspmx.l.google.com" ||
    /^alt[1-4]\.aspmx\.l\.google\.com$/.test(h) ||
    /^aspmx\d*\.googlemail\.com$/.test(h)
  );
}

export function isSpf(value: string): boolean {
  return /^v=spf1(\s|$)/i.test(unquoteTxt(value).trim());
}

function spfTerms(value: string): string[] {
  return unquoteTxt(value).trim().split(/\s+/).filter(Boolean);
}

export function spfIncludesGoogle(value: string): boolean {
  return spfTerms(value).some((t) => /^\+?include:_spf\.google\.com\.?$/i.test(t));
}

/**
 * Google's include put before the record's first "all" mechanism or redirect modifier
 * (terms after "all" are never evaluated), else at the end.
 */
export function mergeSpf(value: string): string {
  const terms = spfTerms(value);
  const at = terms.findIndex((t, i) => i > 0 && (/^[+\-~?]?all$/i.test(t) || /^redirect=/i.test(t)));
  if (at < 0) terms.push(GOOGLE_SPF_INCLUDE);
  else terms.splice(at, 0, GOOGLE_SPF_INCLUDE);
  return terms.join(" ");
}

/** DNS lookups an SPF record costs at its own level (include, a, mx, ptr, exists, redirect). */
export function spfLookupCount(value: string): number {
  return spfTerms(value).filter((t) => /^[+\-~?]?(include:|exists:|ptr\b|a(?=$|[:/])|mx(?=$|[:/]))/i.test(t) || /^redirect=/i.test(t)).length;
}

export function isDmarc(value: string): boolean {
  return /^v=DMARC1\s*(;|$)/i.test(unquoteTxt(value).trim());
}

/** "10 mx1.zoho.com, 20 mx2.zoho.com": MX records in one stable line (by priority, then host). */
export function describeMx(records: Array<{ content: string; priority?: number | null }>): string {
  return records
    .map((r) => ({ host: normName(r.content) || ".", priority: r.priority ?? 0 }))
    .sort((a, b) => a.priority - b.priority || a.host.localeCompare(b.host))
    .map((r) => `${r.priority} ${r.host}`)
    .join(", ");
}

function describeTxt(records: Array<{ content: string }>): string {
  return records.map((r) => `"${unquoteTxt(r.content)}"`).join(", ");
}

function spfLookupNote(value: string): string {
  const n = spfLookupCount(value);
  return n > SPF_LOOKUP_LIMIT
    ? ` It now needs ${n} DNS lookups, more than the ${SPF_LOOKUP_LIMIT} SPF allows: shorten it at the DNS host, or receivers may fail it.`
    : "";
}

// ── reading through the provider ────────────────────────────────────────────

async function listMx(t: ZoneTarget, name: string): Promise<DnsRecord[]> {
  // filtered again here: an adapter may hand back more than was asked for
  return (await t.account.adapter.listRecords(t.zone, { type: "MX", name })).filter((r) => r.type === "MX" && normName(r.name) === name);
}

async function listTxt(t: ZoneTarget, name: string): Promise<DnsRecord[]> {
  return (await t.account.adapter.listRecords(t.zone, { type: "TXT", name })).filter((r) => r.type === "TXT" && normName(r.name) === name);
}

/** Create one record; "already there" counts as created (the read-back decides). */
async function create(t: ZoneTarget, rec: { type: "MX" | "TXT"; name: string; content: string; priority?: number; ttl?: number }): Promise<string | null> {
  try {
    return await t.account.adapter.createRecord(t.zone, { ...rec, ttl: rec.ttl ?? recordTtl(t.account) });
  } catch (e) {
    if (e instanceof DnsProviderError && e.kind === "duplicate") return null;
    throw e;
  }
}

function lockKey(t: ZoneTarget): string {
  return `${t.account.id}:${t.zone.name}`;
}

function via(t: ZoneTarget): string {
  return describeAccount(t.account);
}

function unconfirmed(t: ZoneTarget, value: string, priority: number | null, id: string | null, extra: Partial<MailRecordResult> = {}): MailRecordResult {
  return {
    state: "failed",
    value,
    priority,
    note: `${via(t)} accepted the record but does not list it yet. It is checked again every few minutes and not created a second time; check it at the DNS host if this stays.`,
    providerRecordId: id,
    wrote: true,
    ...extra,
  };
}

function stillUnconfirmed(t: ZoneTarget, value: string, priority: number | null): MailRecordResult {
  return {
    state: "failed",
    value,
    priority,
    note: `${via(t)} accepted the record earlier but still does not list it, so it is not created again. Check it at the DNS host, then press Retry.`,
    wrote: false,
  };
}

// ── MX ──────────────────────────────────────────────────────────────────────

/** Google's MX on `domain`: there already, added (none at all before), or a conflict (other mail servers, untouched). */
export async function ensureGoogleMx(t: ZoneTarget, domain: string, opts: WriteOptions = {}): Promise<MailRecordResult> {
  const name = normName(domain);
  return withDnsLock(lockKey(t), async () => {
    const mx = await listMx(t, name);
    const foreign = mx.filter((r) => !isGoogleMx(r.content));
    const google = mx.filter((r) => isGoogleMx(r.content));
    if (foreign.length > 0) {
      const listed = describeMx(foreign);
      return {
        state: "conflict",
        value: GOOGLE_MX_HOST,
        priority: GOOGLE_MX_PRIORITY,
        note: `Other mail servers on ${name}: ${listed}. They were left as they are: confirm Replace with Google MX to remove them and add ${GOOGLE_MX_HOST}.`,
        previousValue: listed,
        wrote: false,
      };
    }
    if (google.length > 0) {
      const ours = google.find((r) => normName(r.content) === GOOGLE_MX_HOST) ?? google[0]!;
      return {
        state: "exists",
        value: normName(ours.content),
        priority: ours.priority ?? null,
        note: `Google's MX is there: ${describeMx(google)}.`,
        providerRecordId: ours.id,
        wrote: false,
      };
    }
    if (opts.unconfirmedId) return stillUnconfirmed(t, GOOGLE_MX_HOST, GOOGLE_MX_PRIORITY);
    const id = await create(t, { type: "MX", name, content: GOOGLE_MX_HOST, priority: GOOGLE_MX_PRIORITY });
    const back = (await listMx(t, name)).find((r) => normName(r.content) === GOOGLE_MX_HOST);
    if (!back) return unconfirmed(t, GOOGLE_MX_HOST, GOOGLE_MX_PRIORITY, id);
    return {
      state: "added",
      value: GOOGLE_MX_HOST,
      priority: back.priority ?? GOOGLE_MX_PRIORITY,
      note: `Added through ${via(t)}.`,
      providerRecordId: back.id,
      wrote: true,
    };
  });
}

/**
 * Staff confirmed a conflict: delete exactly the other MX listed then (`listed`, as
 * describeMx gave it) and make Google's MX the domain's. Google's MX is created first, so
 * the domain never has no MX at all. When the other MX are no longer the ones listed,
 * nothing is changed (`changed`, with the MX there now in previousValue).
 */
export async function replaceGoogleMx(t: ZoneTarget, domain: string, listed: string): Promise<MailRecordResult> {
  const name = normName(domain);
  return withDnsLock(lockKey(t), async () => {
    const mx = await listMx(t, name);
    const foreign = mx.filter((r) => !isGoogleMx(r.content));
    const now = describeMx(foreign);
    if (now !== listed) {
      return {
        state: foreign.length > 0 ? "conflict" : "exists",
        value: GOOGLE_MX_HOST,
        priority: GOOGLE_MX_PRIORITY,
        note:
          foreign.length > 0
            ? `Other mail servers on ${name}: ${now}. They changed since the conflict was found, so nothing was removed: check them, then confirm Replace with Google MX again.`
            : `The other mail servers listed before are gone from ${name}; nothing was removed.`,
        previousValue: foreign.length > 0 ? now : undefined,
        wrote: false,
        changed: true,
      };
    }
    let id: string | null = null;
    let wrote = false;
    if (!mx.some((r) => isGoogleMx(r.content))) {
      id = await create(t, { type: "MX", name, content: GOOGLE_MX_HOST, priority: GOOGLE_MX_PRIORITY });
      wrote = true;
    }
    const refused: string[] = [];
    for (const r of foreign) {
      try {
        await t.account.adapter.deleteRecord(t.zone, r.id);
        wrote = true;
      } catch (e) {
        // gone already is what we want
        if (e instanceof DnsProviderError && e.kind === "not_found") continue;
        refused.push(`${r.priority ?? 0} ${normName(r.content)} (${(e as Error).message})`);
      }
    }
    const back = await listMx(t, name);
    const googleBack = back.filter((r) => isGoogleMx(r.content));
    const left = back.filter((r) => !isGoogleMx(r.content));
    const ours = googleBack.find((r) => normName(r.content) === GOOGLE_MX_HOST) ?? googleBack[0];
    if (!ours) return unconfirmed(t, GOOGLE_MX_HOST, GOOGLE_MX_PRIORITY, id, { previousValue: listed, wrote });
    if (left.length > 0) {
      return {
        state: "failed",
        value: GOOGLE_MX_HOST,
        priority: GOOGLE_MX_PRIORITY,
        note: `Google's MX is on ${name}, but ${via(t)} still lists other mail servers: ${describeMx(left)}${refused.length ? ` (refused: ${refused.join("; ")})` : ""}. Remove them at the DNS host, or press Retry.`,
        previousValue: listed,
        providerRecordId: ours.id,
        wrote,
      };
    }
    return {
      state: "added",
      value: normName(ours.content),
      priority: ours.priority ?? GOOGLE_MX_PRIORITY,
      note: `Replaced ${listed} with ${GOOGLE_MX_HOST} through ${via(t)}.`,
      previousValue: listed,
      providerRecordId: ours.id,
      wrote: true,
    };
  });
}

// ── SPF ─────────────────────────────────────────────────────────────────────

/**
 * One SPF record at `domain` that includes Google: there already, created (none before),
 * merged into the one there (its old value kept in previousValue), or a conflict (more
 * than one SPF record: never another one added).
 */
export async function ensureGoogleSpf(t: ZoneTarget, domain: string, opts: WriteOptions = {}): Promise<MailRecordResult> {
  const name = normName(domain);
  return withDnsLock(lockKey(t), async () => {
    const spf = (await listTxt(t, name)).filter((r) => isSpf(r.content));
    if (spf.length > 1) {
      const listed = describeTxt(spf);
      return {
        state: "conflict",
        value: DEFAULT_SPF,
        priority: null,
        note: `${name} has ${spf.length} SPF records (${listed}); a domain may have only one, so receivers ignore them all. Merge them into one that includes ${GOOGLE_SPF_INCLUDE} at the DNS host; nothing was changed.`,
        previousValue: listed,
        wrote: false,
      };
    }
    const old = spf[0];
    if (old && spfIncludesGoogle(old.content)) {
      return { state: "exists", value: unquoteTxt(old.content), priority: null, note: "The SPF record includes Google.", providerRecordId: old.id, wrote: false };
    }
    if (opts.unconfirmedId) return stillUnconfirmed(t, old ? mergeSpf(old.content) : DEFAULT_SPF, null);
    if (!old) {
      const prev = opts.previousSpf && isSpf(opts.previousSpf) ? unquoteTxt(opts.previousSpf).trim() : null;
      const value = prev ? (spfIncludesGoogle(prev) ? prev : mergeSpf(prev)) : DEFAULT_SPF;
      const id = await create(t, { type: "TXT", name, content: value });
      const back = (await listTxt(t, name)).find((r) => unquoteTxt(r.content) === value);
      if (!back) return unconfirmed(t, value, null, id);
      return { state: "added", value, priority: null, note: `Added through ${via(t)}.`, providerRecordId: back.id, wrote: true };
    }

    // Merge. The interface has no update: delete the old record, then create the merged
    // one (two SPF records at once would be invalid). If the create fails, the old value
    // is created again, so the domain's SPF is never lost.
    const oldValue = unquoteTxt(old.content);
    const merged = mergeSpf(oldValue);
    try {
      await t.account.adapter.deleteRecord(t.zone, old.id);
    } catch (e) {
      if (!(e instanceof DnsProviderError && e.kind === "not_found")) throw e;
    }
    let id: string | null;
    try {
      id = await create(t, { type: "TXT", name, content: merged });
    } catch (e) {
      const why = (e as Error).message;
      const oldTtl = old.ttl && old.ttl >= providerInfo(t.account.provider).minTtl ? old.ttl : undefined;
      try {
        await create(t, { type: "TXT", name, content: oldValue, ttl: oldTtl });
      } catch (e2) {
        return {
          state: "failed",
          value: merged,
          priority: null,
          note: `${via(t)} did not take the merged SPF record (${why}), and putting the old one back failed too (${(e2 as Error).message}). ${name} has NO SPF record now: add it back by hand at once: "${oldValue}" (or the merged value shown).`,
          previousValue: oldValue,
          wrote: true,
          spfLost: true,
        };
      }
      return {
        state: "failed",
        value: merged,
        priority: null,
        // not retried by the sweep (each try deletes the domain's SPF for a moment): staff press Retry
        note: `${via(t)} did not take the merged SPF record (${why}); the old one was put back unchanged. Press Retry to try the merge again.`,
        previousValue: oldValue,
        wrote: false,
      };
    }
    const back = (await listTxt(t, name)).find((r) => unquoteTxt(r.content) === merged);
    if (!back) return unconfirmed(t, merged, null, id, { previousValue: oldValue, merged: true });
    return {
      state: "added",
      value: merged,
      priority: null,
      note: `Merged with the SPF record that was there ("${oldValue}") through ${via(t)}.${spfLookupNote(merged)}`,
      previousValue: oldValue,
      providerRecordId: back.id,
      wrote: true,
      merged: true,
    };
  });
}

// ── DMARC ───────────────────────────────────────────────────────────────────

/** A DMARC record at _dmarc.`domain`: any one there is kept as it is; else `value` is created. */
export async function ensureDmarc(t: ZoneTarget, domain: string, value: string, opts: WriteOptions = {}): Promise<MailRecordResult> {
  const name = `_dmarc.${normName(domain)}`;
  return withDnsLock(lockKey(t), async () => {
    const dmarc = (await listTxt(t, name)).filter((r) => isDmarc(r.content));
    if (dmarc.length > 0) {
      const there = unquoteTxt(dmarc[0]!.content);
      return { state: "exists", value: there, priority: null, note: `A DMARC record is there ("${there}"); it was left as it is.`, providerRecordId: dmarc[0]!.id, wrote: false };
    }
    if (opts.unconfirmedId) return stillUnconfirmed(t, value, null);
    const id = await create(t, { type: "TXT", name, content: value });
    const back = (await listTxt(t, name)).find((r) => unquoteTxt(r.content) === value);
    if (!back) return unconfirmed(t, value, null, id);
    return { state: "added", value, priority: null, note: `Added through ${via(t)}.`, providerRecordId: back.id, wrote: true };
  });
}

// ── public DNS (records added by hand) ──────────────────────────────────────

/** The two lookups used; injectable so tests never reach the network. */
export interface PublicDns {
  resolveMx(name: string): Promise<Array<{ exchange: string; priority: number }>>;
  resolveTxt(name: string): Promise<string[][]>;
}

const PUBLIC_SERVERS = ["1.1.1.1", "8.8.8.8"];
const PUBLIC_TRY_MS = 3_000;
const PUBLIC_TIMEOUT_MS = 8_000;
// special-use names (RFC 2606 / 6761) are never in public DNS: not asked
const SPECIAL_TLDS = new Set(["test", "example", "invalid", "localhost", "local"]);
// "no such name" and "no such record": nothing is there
const NOTHING = new Set(["ENODATA", "ENOTFOUND", "NODATA", "NOTFOUND"]);

let injected: PublicDns | null = null;
let resolver: PublicDns | null = null;

/** Tests: answer public lookups from `dns` (null: back to the real resolvers). */
export function setPublicDnsForTests(dns: PublicDns | null): void {
  injected = dns;
}

function realResolver(): PublicDns {
  if (!resolver) {
    const r = new Resolver({ timeout: PUBLIC_TRY_MS, tries: 1 });
    r.setServers(PUBLIC_SERVERS);
    resolver = { resolveMx: (n) => r.resolveMx(n), resolveTxt: (n) => r.resolveTxt(n) };
  }
  return resolver;
}

async function lookup<T>(name: string, ask: (dns: PublicDns) => Promise<T[]>): Promise<T[]> {
  const n = normName(name);
  if (!injected && SPECIAL_TLDS.has(n.split(".").pop() ?? "")) return [];
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`public DNS did not answer within ${PUBLIC_TIMEOUT_MS / 1000} seconds`)), PUBLIC_TIMEOUT_MS);
  });
  try {
    return await Promise.race([ask(injected ?? realResolver()), late]);
  } catch (e) {
    if (NOTHING.has((e as { code?: string }).code ?? "")) return [];
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

async function publicTxt(name: string): Promise<string[]> {
  return (await lookup(name, (d) => d.resolveTxt(normName(name)))).map((chunks) => chunks.join(""));
}

export type PublicCheck = { found: true; seen: string } | { found: false; seen: string | null; note?: string; value?: string };

/** Is Google's MX live on `domain`? Not found: the other mail servers live there, if any. */
export async function publicGoogleMx(domain: string): Promise<PublicCheck> {
  const mx = (await lookup(domain, (d) => d.resolveMx(normName(domain)))).map((m) => ({ content: m.exchange, priority: m.priority }));
  const google = mx.filter((r) => isGoogleMx(r.content));
  if (google.length > 0) return { found: true, seen: describeMx(google) };
  const other = mx.length > 0 ? describeMx(mx) : null;
  return {
    found: false,
    seen: other,
    note: other ? `Other mail servers are live on ${normName(domain)} (${other}): replace them with ${GOOGLE_MX_HOST}, priority ${GOOGLE_MX_PRIORITY}.` : undefined,
  };
}

/** Is an SPF record that includes Google live on `domain`? Not found: the value to set, when one is there without Google. */
export async function publicGoogleSpf(domain: string): Promise<PublicCheck> {
  const spf = (await publicTxt(domain)).filter(isSpf);
  const good = spf.find(spfIncludesGoogle);
  if (good) return { found: true, seen: good };
  if (spf.length > 1) {
    return { found: false, seen: describeTxt(spf.map((content) => ({ content }))), note: `${normName(domain)} has ${spf.length} SPF records: merge them into one that includes ${GOOGLE_SPF_INCLUDE}.` };
  }
  if (spf.length === 1) {
    const merged = mergeSpf(spf[0]!);
    return { found: false, seen: spf[0]!, value: merged, note: `${normName(domain)} has an SPF record without Google ("${spf[0]}"): change it to the value shown.` };
  }
  return { found: false, seen: null };
}

/** Is any DMARC record live at _dmarc.`domain`? */
export async function publicDmarc(domain: string): Promise<PublicCheck> {
  const found = (await publicTxt(`_dmarc.${normName(domain)}`)).find(isDmarc);
  return found ? { found: true, seen: found } : { found: false, seen: null };
}

/** Is the TXT `value` live on `domain`? */
export async function publicTxtValue(domain: string, value: string): Promise<PublicCheck> {
  const v = value.trim();
  const found = v ? (await publicTxt(domain)).find((x) => x.trim() === v) : undefined;
  return found ? { found: true, seen: found } : { found: false, seen: null };
}
