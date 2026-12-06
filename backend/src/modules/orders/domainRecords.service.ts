import type { OrderDomainRecord, OrderStatus, Prisma } from "@prisma/client";
import { prisma } from "../../lib/database.js";
import { ConflictError, NotFoundError } from "../../lib/errors.js";
import { logger } from "../../lib/logger.js";
import { withRedisLock } from "../../lib/redisLock.js";
import { describeAccount, dnsAccountRef, isDnsConfigured, resolveDnsZone, type DnsAccountRefData } from "../../lib/dns/index.js";
import {
  DEFAULT_SPF,
  GOOGLE_MX_HOST,
  GOOGLE_MX_PRIORITY,
  ensureDmarc,
  ensureGoogleMx,
  ensureGoogleSpf,
  isSpf,
  mergeSpf,
  publicDmarc,
  publicGoogleMx,
  publicGoogleSpf,
  publicTxtValue,
  replaceGoogleMx,
  type MailRecordResult,
  type PublicCheck,
  type ZoneTarget,
} from "../../lib/dns/records.js";
import { DnsProviderError } from "../../lib/dns/types.js";
import { normName } from "../../lib/dns/util.js";
import { writeAudit } from "../audit/audit.service.js";
import { getDmarcTemplate } from "../settings/settings.service.js";
import { dnsAccountForDomain, type TxtPublishResult } from "./domainVerify.service.js";
import { CLOSED_ORDER_STATUSES } from "./orderProvisioningEngine.js";

// ─────────────────────────────────────────────────────────────────────────────
// The DNS records a NEW order domain needs for Google mail (OrderDomainRecord, one row
// per kind): the verification TXT (published by publishVerificationTxt, mirrored here),
// MX, SPF and DMARC (written here, through the same DNS account as the TXT, by
// lib/dns/records.ts).
//
// - Rows are made when the domain's verification TXT is first published during its setup
//   (noteVerificationRecord), never for a domain the client already had (an add-on of
//   users to an earlier order's domain) nor for imported domains, which never go through
//   that setup. The Retry endpoint makes them for any other open domain.
// - The domain-verify sweep (sweepDomainRecords) runs one pass per domain per sweep for
//   domains up to 3 days old whose rows are still pending, manual, failed or conflict.
//   Rows that are added or exists are never checked again by the sweep (they are done;
//   re-reading them every few minutes would only spend provider rate limits). Staff can
//   re-check every row with Retry. A failed SPF merge whose old record was put back is
//   retried by staff only (each try deletes the SPF for a moment).
// - No DNS account can write the zone (none set up, the zone in none of them, or served
//   elsewhere: external_ns): the rows are "manual", with the exact values to add, and each
//   sweep looks for them in public DNS (lib/dns/records.ts publicGoogleMx and the rest).
// - Each state change of MX, SPF or DMARC is journaled once (DNS_RECORD_*). The
//   verification TXT is journaled by publishVerificationTxt already.
// ─────────────────────────────────────────────────────────────────────────────

export const RECORD_KINDS = ["verification", "mx", "spf", "dmarc"] as const;
export type RecordKind = (typeof RECORD_KINDS)[number];
const MAIL_KINDS = ["mx", "spf", "dmarc"] as const;
type MailKind = (typeof MAIL_KINDS)[number];

export type RecordState = "pending" | "added" | "exists" | "manual" | "conflict" | "failed";

export const RECORD_LABELS: Record<RecordKind, string> = {
  verification: "Google verification",
  mx: "MX",
  spf: "SPF",
  dmarc: "DMARC",
};

/** States the sweep keeps checking. */
export const OPEN_RECORD_STATES: RecordState[] = ["pending", "manual", "failed", "conflict"];

export const DNS_RECORD_ADDED = "order_domain.dns_record_added";
export const DNS_RECORD_EXISTS = "order_domain.dns_record_exists";
export const DNS_RECORD_FAILED = "order_domain.dns_record_failed";
export const DNS_RECORD_CONFLICT = "order_domain.dns_record_conflict";

const JOURNALED: Partial<Record<RecordState, string>> = {
  added: DNS_RECORD_ADDED,
  exists: DNS_RECORD_EXISTS,
  failed: DNS_RECORD_FAILED,
  conflict: DNS_RECORD_CONFLICT,
};

const PENDING_NOTE = "Written through the domain's DNS account within a few minutes.";
const BY_HAND_SUFFIX = " The system looks for it in public DNS every few minutes.";
/** one sweep's records step stops starting passes after this long (the rest wait for the next sweep) */
const SWEEP_BUDGET_MS = 120_000;
const PASS_LOCK = { leaseMs: 60_000, maxHoldMs: 5 * 60_000 };

/** A row as the order page shows it (getOrder, and the records endpoints). */
export interface DomainRecordView {
  kind: string;
  state: string;
  name: string;
  value: string;
  priority: number | null;
  note: string | null;
  addedAt: Date | null;
}

/** A row as the order's Progress card shows it. */
export interface ProgressRecord {
  kind: string;
  label: string;
  type: string;
  name: string;
  value: string;
  priority: number | null;
  state: string;
  note: string | null;
  /** addedAt, else checkedAt */
  at: string | null;
}

type RowLike = Pick<OrderDomainRecord, "kind" | "type" | "name" | "value" | "priority" | "state" | "note" | "addedAt" | "checkedAt">;

/** The rows in kind order (verification, MX, SPF, DMARC); unknown kinds left out. */
export function sortRecords<T extends { kind: string }>(rows: T[]): T[] {
  return RECORD_KINDS.flatMap((k) => rows.filter((r) => r.kind === k).slice(0, 1));
}

export function recordView(r: RowLike): DomainRecordView {
  return { kind: r.kind, state: r.state, name: r.name, value: r.value, priority: r.priority, note: r.note, addedAt: r.addedAt };
}

export function progressRecord(r: RowLike): ProgressRecord {
  const at = r.addedAt ?? r.checkedAt;
  return {
    kind: r.kind,
    label: RECORD_LABELS[r.kind as RecordKind] ?? r.kind,
    type: r.type,
    name: r.name,
    value: r.value,
    priority: r.priority,
    state: r.state,
    note: r.note,
    at: at ? at.toISOString() : null,
  };
}

// ── the domain ───────────────────────────────────────────────────────────────

const DOMAIN_SELECT = {
  id: true,
  orderId: true,
  domain: true,
  status: true,
  removedAt: true,
  createdAt: true,
  verificationStatus: true,
  verificationToken: true,
  dnsAccountId: true,
  adminAccountId: true,
  dnsAccount: { select: { id: true, label: true, provider: true } },
  order: { select: { status: true } },
  users: { select: { email: true, emailPrefix: true, isWorkspaceAdmin: true, status: true, createdAt: true } },
  records: true,
} satisfies Prisma.OrderDomainSelect;

type Dom = NonNullable<Awaited<ReturnType<typeof loadDomain>>>;

function loadDomain(id: string) {
  return prisma.orderDomain.findUnique({ where: { id }, select: DOMAIN_SELECT });
}

/** Not being or already cancelled, and its order not closed. */
function isOpen(od: { status: string; removedAt: Date | null; order: { status: OrderStatus } }): boolean {
  return od.status !== "cancelling" && od.status !== "cancelled" && od.removedAt === null && !CLOSED_ORDER_STATUSES.includes(od.order.status);
}

/**
 * A domain the client already had when this order was placed (an add-on of users): an
 * older order's row of the same domain that was live then (createOrder pins such a domain
 * to its pool and carries its verification forward).
 */
async function isAddOn(od: { id: string; domain: string; createdAt: Date }): Promise<boolean> {
  const earlier = await prisma.orderDomain.findMany({
    where: { domain: od.domain, id: { not: od.id }, createdAt: { lt: od.createdAt } },
    select: { status: true, removedAt: true },
  });
  return earlier.some((r) => (r.removedAt ? r.removedAt > od.createdAt : r.status !== "cancelled"));
}

/** The domain's admin mailbox: its workspace admin, else its first user (postmaster when it has none). */
function adminMailbox(od: Pick<Dom, "domain" | "users">): string {
  const live = od.users.filter((u) => u.status !== "deleted");
  const pool = live.length > 0 ? live : od.users;
  const first = [...pool].sort(
    (a, b) => Number(b.isWorkspaceAdmin) - Number(a.isWorkspaceAdmin) || a.createdAt.getTime() - b.createdAt.getTime() || a.emailPrefix.localeCompare(b.emailPrefix),
  )[0];
  return first ? first.email.trim().toLowerCase() : `postmaster@${normName(od.domain)}`;
}

/** The DMARC record ALMS writes for the domain: the Settings template with {admin} filled in. */
async function dmarcValue(od: Pick<Dom, "domain" | "users">): Promise<string> {
  return (await getDmarcTemplate()).replace(/\{admin\}/g, adminMailbox(od));
}

/**
 * The domain's rows by kind, the missing ones created (pending). null for a domain the
 * client already had (no rows are ever made for it).
 */
async function ensureRows(od: Dom): Promise<Map<RecordKind, OrderDomainRecord> | null> {
  if (od.records.length === 0 && (await isAddOn(od))) return null;
  const have = new Set(od.records.map((r) => r.kind));
  if (RECORD_KINDS.some((k) => !have.has(k))) {
    const d = normName(od.domain);
    const planned: Array<{ kind: RecordKind; type: string; name: string; value: string; priority: number | null }> = [
      { kind: "verification", type: "TXT", name: d, value: od.verificationToken ?? "", priority: null },
      { kind: "mx", type: "MX", name: d, value: GOOGLE_MX_HOST, priority: GOOGLE_MX_PRIORITY },
      { kind: "spf", type: "TXT", name: d, value: DEFAULT_SPF, priority: null },
      { kind: "dmarc", type: "TXT", name: `_dmarc.${d}`, value: have.has("dmarc") ? "" : await dmarcValue(od), priority: null },
    ];
    await prisma.orderDomainRecord.createMany({
      data: planned
        .filter((p) => !have.has(p.kind))
        .map((p) => ({ ...p, orderDomainId: od.id, state: "pending", note: p.kind === "verification" ? null : PENDING_NOTE })),
      skipDuplicates: true,
    });
    od.records = await prisma.orderDomainRecord.findMany({ where: { orderDomainId: od.id } });
  }
  return new Map(od.records.map((r) => [r.kind as RecordKind, r]));
}

// ── the verification TXT (mirrored from publishVerificationTxt) ──────────────

function clip(s: string, max = 300): string {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length > max ? `${t.slice(0, max - 1).trimEnd()}…` : t;
}

function errorText(e: unknown): string {
  return clip(String((e as Error)?.message ?? e));
}

/**
 * What publishing the domain's verification TXT came to, kept on its "verification" row
 * (made with the other three when missing, for a new order domain only): added when ALMS
 * published it, exists when it was there already, manual when it has to be added by hand,
 * failed with the provider's error. A row already added or there keeps that state
 * through a later miss. When no DNS account can write the zone, MX, SPF and DMARC still
 * pending go to manual as well (they go where the TXT goes). Never throws.
 */
export async function noteVerificationRecord(odRef: { id: string }, token: string, r: TxtPublishResult & { created?: boolean }): Promise<void> {
  try {
    const od = await loadDomain(odRef.id);
    if (!od || !isOpen(od)) return;
    const rows = await ensureRows(od);
    if (!rows) return;
    const row = rows.get("verification")!;
    const value = token.trim();
    const now = new Date();
    const done = (row.state === "added" || row.state === "exists") && row.value === value;
    let data: Prisma.OrderDomainRecordUpdateInput | null = null;
    if (r.outcome === "published") {
      const via = describeAccount(r.account);
      const ours = r.created === true || (row.addedByUs && row.value === value);
      data = ours
        ? { state: "added", addedByUs: true, addedAt: r.created || !row.addedAt ? now : row.addedAt, note: `Published through ${via}.` }
        : { state: "exists", note: `Already in ${via}.` };
      data.dnsAccountId = r.account.id;
    } else if (!done) {
      data =
        r.outcome === "error"
          ? {
              state: "failed",
              note: `${r.account ? `${describeAccount(r.account)} did not take it` : "It could not be published"} (${errorText(r.error)}). Tried again every few minutes.`,
            }
          : { state: "manual", note: `${byHandNote(r.outcome, od.domain)}${BY_HAND_SUFFIX}` };
    }
    if (data) await prisma.orderDomainRecord.update({ where: { id: row.id }, data: { ...data, value, checkedAt: now } });

    if (r.outcome === "no_zone" || r.outcome === "not_configured") {
      const pending = MAIL_KINDS.map((k) => rows.get(k)!).filter((x) => x.state === "pending");
      if (pending.length > 0) {
        await prisma.orderDomainRecord.updateMany({
          where: { id: { in: pending.map((x) => x.id) }, state: "pending" },
          data: { state: "manual", note: `${byHandNote(r.outcome, od.domain)}${BY_HAND_SUFFIX}` },
        });
      }
    }
  } catch (e) {
    logger.warn({ err: errorText(e), orderDomainId: odRef.id }, "saving the verification record's state failed");
  }
}

function byHandNote(reason: "no_zone" | "not_configured", domain: string): string {
  return reason === "not_configured"
    ? `No DNS account is set up (Settings → DNS accounts): add this record by hand at ${normName(domain)}'s DNS host.`
    : `${normName(domain)}'s DNS is not in a DNS account the system can write to (Settings → DNS accounts): add this record by hand at its DNS host.`;
}

// ── one pass ─────────────────────────────────────────────────────────────────

/** Where the records go: through an account and zone, by hand, or nowhere for now (the account could not be asked). */
type Where =
  | { mode: "write"; target: ZoneTarget; account: DnsAccountRefData }
  | { mode: "manual"; note: string; account?: DnsAccountRefData }
  | { mode: "error"; error: string };

/** The same account the verification TXT uses (dnsAccountForDomain, then the resolver). */
async function whereRecordsGo(od: Dom): Promise<Where> {
  const d = normName(od.domain);
  const chosen = await dnsAccountForDomain({ id: od.id, dnsAccountId: od.dnsAccountId });
  const none: Where = { mode: "manual", note: byHandNote("not_configured", d) };
  if (!chosen && !(await isDnsConfigured())) return none;
  const r = await resolveDnsZone(d, { onlyAccountId: chosen });
  if (r.state === "not_configured") return none;
  if (r.state === "error") return { mode: "error", error: clip(r.error) };
  if (r.state === "missing") {
    const named = chosen && od.dnsAccount?.id === chosen ? describeAccount(dnsAccountRef(od.dnsAccount)) : null;
    return {
      mode: "manual",
      note: named
        ? `${d}'s DNS zone is not in ${named}, the DNS account this domain uses: add this record by hand at its DNS host.`
        : `${d}'s DNS is in none of our DNS accounts (Settings → DNS accounts): add this record by hand at its DNS host.`,
    };
  }
  const account = dnsAccountRef(r.account);
  if (r.zone.status === "external_ns") {
    const ns = r.zone.nameServers?.length ? ` (${r.zone.nameServers.join(", ")})` : "";
    return {
      mode: "manual",
      account,
      note: `${describeAccount(account)} holds ${d}, but its nameservers point elsewhere${ns}, so nothing written there is served: add this record where the domain's DNS is.`,
    };
  }
  return { mode: "write", target: { account: r.account, zone: r.zone }, account };
}

/** What a pass found for one row (a MailRecordResult, or a manual or failed state). */
interface Outcome extends Omit<MailRecordResult, "state"> {
  state: RecordState;
}

/** A record ALMS created that the provider never listed back: not created again (lib/dns/records.ts). */
function unconfirmedId(row: OrderDomainRecord): string | null {
  return row.addedByUs && row.providerRecordId && !row.addedAt ? row.providerRecordId : null;
}

/**
 * An SPF merge that failed and whose old record was put back: only staff retry it (each
 * try deletes the domain's SPF for a moment, so the sweep does not repeat it every few
 * minutes against a provider that keeps refusing).
 */
function mergeFailed(row: OrderDomainRecord): boolean {
  return row.kind === "spf" && row.state === "failed" && !row.addedByUs && !!row.previousValue && isSpf(row.previousValue) && row.value === mergeSpf(row.previousValue);
}

async function writeKind(kind: MailKind, t: ZoneTarget, od: Dom, row: OrderDomainRecord, dmarc: string): Promise<MailRecordResult> {
  const opts = { unconfirmedId: unconfirmedId(row) };
  if (kind === "mx") return ensureGoogleMx(t, od.domain, opts);
  if (kind === "spf") return ensureGoogleSpf(t, od.domain, { ...opts, previousSpf: row.addedByUs ? row.previousValue : null });
  return ensureDmarc(t, od.domain, dmarc, opts);
}

/** A row that has to be added by hand: is it in public DNS yet? */
async function checkByHand(kind: MailKind, od: Dom, row: OrderDomainRecord, note: string, dmarc: string): Promise<Outcome> {
  const planned = kind === "mx" ? GOOGLE_MX_HOST : kind === "spf" ? DEFAULT_SPF : dmarc;
  const priority = kind === "mx" ? GOOGLE_MX_PRIORITY : null;
  let c: PublicCheck;
  try {
    c = kind === "mx" ? await publicGoogleMx(od.domain) : kind === "spf" ? await publicGoogleSpf(od.domain) : await publicDmarc(od.domain);
  } catch (e) {
    return { state: "manual", value: row.state === "manual" ? row.value : planned, priority, note: `${note} Public DNS could not be read (${errorText(e)}); checked again every few minutes.`, wrote: false };
  }
  if (c.found) {
    return {
      state: "exists",
      value: kind === "mx" ? planned : c.seen,
      priority,
      note: kind === "mx" ? `Found in public DNS: ${c.seen}.` : "Found in public DNS.",
      wrote: false,
    };
  }
  return { state: "manual", value: c.value ?? planned, priority, note: `${note}${c.note ? ` ${c.note}` : ""}${BY_HAND_SUFFIX}`, wrote: false };
}

interface SaveCtx {
  now: Date;
  account?: DnsAccountRefData;
  actorEmail?: string;
  /** staff confirmed Replace with Google MX */
  replaced?: boolean;
}

/** Store what a pass found for one row; journal it when its state changed. */
async function saveRow(od: Dom, row: OrderDomainRecord, out: Outcome, x: SaveCtx): Promise<OrderDomainRecord> {
  // a record ALMS added that is found again stays "added"
  const state: RecordState = out.state === "exists" && row.addedByUs ? "added" : out.state;
  const added = state === "added";
  const saved = await prisma.orderDomainRecord.update({
    where: { id: row.id },
    data: {
      state,
      value: out.value,
      priority: out.priority,
      note: out.note,
      checkedAt: x.now,
      addedByUs: row.addedByUs || out.wrote,
      addedAt: added ? (out.wrote || !row.addedAt ? x.now : row.addedAt) : row.addedAt,
      ...(out.previousValue !== undefined ? { previousValue: out.previousValue } : {}),
      ...(out.providerRecordId !== undefined ? { providerRecordId: out.providerRecordId } : {}),
      ...(x.account ? { dnsAccountId: x.account.id } : {}),
    },
  });
  const eventType = JOURNALED[state];
  if (eventType && state !== row.state) {
    // the account by name, never a key
    const via = x.account ? { account: x.account.label, provider: x.account.provider, providerLabel: x.account.providerLabel, accountId: x.account.id } : {};
    await writeAudit({
      eventType,
      actorType: x.actorEmail ? "staff" : "system",
      actorEmail: x.actorEmail ?? null,
      targetType: "order_domain",
      targetId: od.id,
      targetLabel: od.domain,
      adminAccountId: od.adminAccountId,
      severity: out.spfLost ? "error" : state === "failed" || state === "conflict" ? "warning" : "info",
      payload: {
        kind: row.kind,
        name: row.name,
        value: out.value,
        ...(out.priority !== null ? { priority: out.priority } : {}),
        ...via,
        ...(out.merged ? { merged: true } : {}),
        ...(x.replaced ? { replaced: true } : {}),
        ...(out.previousValue ? { previousValue: out.previousValue } : {}),
        ...(state === "failed" || state === "conflict" ? { note: clip(out.note, 400) } : {}),
        ...(out.spfLost ? { spfLost: true } : {}),
      },
    });
  }
  return saved;
}

/** The verification row: exists once Google verified the domain, or once public DNS shows a TXT added by hand. */
async function passVerification(od: Dom, row: OrderDomainRecord, now: Date): Promise<void> {
  if (row.state === "added" || row.state === "exists") return;
  if (od.verificationStatus === "verified") {
    await prisma.orderDomainRecord.update({ where: { id: row.id }, data: { state: "exists", note: "Google verified the domain, so the record is in place.", checkedAt: now } });
    return;
  }
  if (row.state !== "manual" || !row.value) return;
  let found = false;
  try {
    found = (await publicTxtValue(od.domain, row.value)).found;
  } catch {
    // not readable now: checked again on the next sweep
  }
  await prisma.orderDomainRecord.update({
    where: { id: row.id },
    data: found ? { state: "exists", note: "Found in public DNS.", checkedAt: now } : { checkedAt: now },
  });
}

/**
 * One records pass for a domain: the verification row checked, then MX, SPF and DMARC
 * written or checked. `force`: every row (Retry), else only those still open. null for a
 * domain the client already had, or one that is gone.
 */
async function recordsPass(orderDomainId: string, opts: { force: boolean; actorEmail?: string }): Promise<OrderDomainRecord[] | null> {
  const od = await loadDomain(orderDomainId);
  if (!od) return null;
  const rows = await ensureRows(od);
  if (!rows) return null;
  const now = new Date();
  await passVerification(od, rows.get("verification")!, now);

  const work = MAIL_KINDS.filter((k) => opts.force || (OPEN_RECORD_STATES.includes(rows.get(k)!.state as RecordState) && !mergeFailed(rows.get(k)!)));
  if (work.length > 0) {
    let where: Where;
    try {
      where = await whereRecordsGo(od);
    } catch (e) {
      where = { mode: "error", error: errorText(e) };
    }
    const dmarc = work.includes("dmarc") ? await dmarcValue(od) : "";
    // an account refusing the key, rate limiting or down: the other kinds are not tried this time
    let stop: string | null = null;
    for (const kind of work) {
      const row = rows.get(kind)!;
      const failed = (why: string, account?: DnsAccountRefData): Outcome => ({
        state: "failed",
        value: row.value,
        priority: row.priority,
        note: `${account ? `${describeAccount(account)} did not take it` : "It could not be written"} (${why}). Tried again every few minutes.`,
        wrote: false,
      });
      let out: Outcome;
      let account: DnsAccountRefData | undefined;
      if (where.mode === "error") out = failed(`the DNS account could not be asked: ${where.error}`);
      else if (where.mode === "manual") out = await checkByHand(kind, od, row, where.note, dmarc);
      else {
        account = where.account;
        if (stop) out = failed(stop, account);
        else {
          try {
            out = await writeKind(kind, where.target, od, row, dmarc);
          } catch (e) {
            out = failed(errorText(e), account);
            if (e instanceof DnsProviderError && ["auth", "rate_limited", "unavailable"].includes(e.kind)) stop = errorText(e);
          }
        }
      }
      await saveRow(od, row, out, { now, account, actorEmail: opts.actorEmail });
    }
  }
  return sortRecords(await prisma.orderDomainRecord.findMany({ where: { orderDomainId: od.id } }));
}

// ── the sweep ────────────────────────────────────────────────────────────────

/**
 * The domain-verify sweep's records step: one pass for each open domain created since
 * `since` with a row still to do (pending, manual, failed or conflict; a verification row
 * left behind once Google verified the domain), the least recently checked first. A
 * domain whose pass is running elsewhere (Retry) is skipped. Returns how many passes ran.
 */
export async function sweepDomainRecords(opts: { since: Date; budgetMs?: number }): Promise<number> {
  const open = { in: OPEN_RECORD_STATES };
  const candidates = await prisma.orderDomain.findMany({
    where: {
      createdAt: { gte: opts.since },
      // a domain Google refused (failed) is not written for until it is set up again
      status: { in: ["pending_provision", "provisioning", "active"] },
      removedAt: null,
      order: { status: { notIn: CLOSED_ORDER_STATUSES } },
      OR: [
        { records: { some: { kind: { in: [...MAIL_KINDS] }, state: open } } },
        { records: { some: { kind: "verification", state: "manual" } } },
        { verificationStatus: "verified", records: { some: { kind: "verification", state: { in: ["pending", "failed"] } } } },
      ],
    },
    select: { id: true, records: { select: { checkedAt: true } } },
    take: 300,
  });
  const oldest = (c: (typeof candidates)[number]) => Math.min(...c.records.map((r) => r.checkedAt?.getTime() ?? 0));
  const queue = candidates.sort((a, b) => oldest(a) - oldest(b)).slice(0, 100);
  const stopAt = Date.now() + (opts.budgetMs ?? SWEEP_BUDGET_MS);
  let passes = 0;
  for (const c of queue) {
    if (Date.now() > stopAt) break;
    try {
      const r = await withRedisLock(`records:${c.id}`, () => recordsPass(c.id, { force: false }), { waitMs: 0, ...PASS_LOCK });
      if (r.acquired) passes++;
    } catch (e) {
      logger.warn({ err: errorText(e), orderDomainId: c.id }, "records pass failed");
    }
  }
  return passes;
}

// ── staff actions ────────────────────────────────────────────────────────────

async function openDomainOf(orderId: string, domainId: string) {
  const od = await prisma.orderDomain.findUnique({
    where: { id: domainId },
    select: { id: true, orderId: true, domain: true, status: true, removedAt: true, order: { select: { status: true } } },
  });
  if (!od || od.orderId !== orderId) throw new NotFoundError("Order domain");
  if (!isOpen(od)) throw new ConflictError(`${od.domain} is cancelled (or its order is), so its DNS records are not managed any more.`);
  return od;
}

async function underPassLock<T>(od: { id: string; domain: string }, fn: () => Promise<T>): Promise<T> {
  const r = await withRedisLock(`records:${od.id}`, fn, { waitMs: 30_000, ...PASS_LOCK });
  if (!r.acquired) throw new ConflictError(`The DNS records of ${od.domain} are being checked right now. Try again in a minute.`);
  return r.value;
}

function addOnRefusal(domain: string): ConflictError {
  return new ConflictError(`${domain} was already the client's before this order (users added to it), so the system does not manage its DNS records.`);
}

/** POST …/records/retry: one pass over every row of the domain now (staff), its rows after it. */
export async function retryDomainRecords(orderId: string, domainId: string, actor: { actorEmail?: string } = {}): Promise<DomainRecordView[]> {
  const od = await openDomainOf(orderId, domainId);
  const rows = await underPassLock(od, () => recordsPass(od.id, { force: true, actorEmail: actor.actorEmail }));
  if (!rows) throw addOnRefusal(od.domain);
  return rows.map(recordView);
}

/**
 * POST …/records/mx/replace: staff confirm an MX conflict. Only the other MX listed in the
 * conflict are deleted, Google's MX is added, and the old ones are kept in previousValue.
 * When the domain's MX changed since, nothing is deleted: the row is planned again (a new
 * conflict to confirm, or Google's MX added when the others are gone). Returns the rows.
 */
export async function replaceDomainMx(orderId: string, domainId: string, actor: { actorEmail?: string } = {}): Promise<DomainRecordView[]> {
  const open = await openDomainOf(orderId, domainId);
  return underPassLock(open, async () => {
    const od = await loadDomain(open.id);
    if (!od) throw new NotFoundError("Order domain");
    const rows = await ensureRows(od);
    if (!rows) throw addOnRefusal(od.domain);
    const row = rows.get("mx")!;
    if (row.state !== "conflict" || !row.previousValue) {
      throw new ConflictError(`${od.domain} has no MX conflict to resolve (its MX record is ${row.state}).`);
    }
    const where = await whereRecordsGo(od);
    if (where.mode !== "write") {
      throw new ConflictError(
        `${od.domain}'s MX records can't be changed through a DNS account now: ${where.mode === "manual" ? where.note : where.error}`,
      );
    }
    const now = new Date();
    const x: SaveCtx = { now, account: where.account, actorEmail: actor.actorEmail };
    try {
      const out = await replaceGoogleMx(where.target, od.domain, row.previousValue);
      if (out.changed) await saveRow(od, row, await ensureGoogleMx(where.target, od.domain), x);
      else await saveRow(od, row, out, { ...x, replaced: true });
    } catch (e) {
      await saveRow(
        od,
        row,
        { state: "failed", value: row.value, priority: row.priority, note: `${describeAccount(where.account)} did not take the change (${errorText(e)}). Press Replace with Google MX again, or Retry.`, previousValue: row.previousValue, wrote: false },
        x,
      );
    }
    return sortRecords(await prisma.orderDomainRecord.findMany({ where: { orderDomainId: od.id } })).map(recordView);
  });
}
