import type { AdminAccount } from "@prisma/client";
import { prisma } from "../../lib/database.js";
import { callGoogleApi, forgetGoogleClient } from "../../lib/googleApiClient.js";
import { logger } from "../../lib/logger.js";
import { checkZone, describeAccount, type ZoneCheck } from "../../lib/dns/index.js";
import { writeAudit } from "../audit/audit.service.js";
import { syncAdminLicense } from "../licenses/license.service.js";
import { USERS_SETTLING_MAX_MS } from "../migrations/migrationKinds.js";
import { finalizeClientDomainRemoval, settleRemovedDomain } from "../orders/orderCancellation.service.js";
import { auditPool } from "../poolAudit/poolAudit.service.js";
import { pickProxyForAdmin } from "../proxies/proxy.service.js";
import { ourSystemDomainOf } from "../systemDomains/systemDomain.service.js";
import {
  LIVE_ORDER_DOMAIN,
  ensureSubdomainAddedAndTxt,
  isDomainPrimary,
  purgeDomainUsers,
  resolveSystemSubdomain,
} from "./adminRotation.service.js";
import { recordPoolEvent } from "./poolEvent.service.js";
import { assertPoolLockHeld, deleteAccount, listWorkspaceAccounts, withPoolLock } from "./poolHandover.service.js";
import { googleStatus, isOnDomain, isRunAsEmail, operatorOnSubdomain, recycledSubdomain, runsAsClientAdmin } from "./poolOperator.js";
import { noteRestoredPasswordTrusted } from "./poolSecure.service.js";
import { verifyAndMakePrimaryForAdmin } from "./primaryDomainAutomation.service.js";

// ─────────────────────────────────────────────────────────────────────────────
// Recycling a client's own workspace ("Client A": bought on the client's own domain,
// which is the workspace primary; the stored admin is the client's admin). When the
// client cancels, a pool_recycle migration task (migration.service.ts) turns the pool
// into one of ours, one step at a time:
//   prepare                our sub-domain in the workspace, with its DNS TXT
//   make_primary           our sub-domain made the workspace primary (browser: Google
//                          has no API for it), signed in as the client's admin
//   bring_operator         a fresh admin of ours on the sub-domain, created acting as the
//                          client's admin; the system switches to it once Google lets it
//                          act (poolHandover.service.ts, bringOperatorForRecycle)
//   clear_client           acting as our admin: every other super admin made a regular
//                          user, then every account that is not on our sub-domain deleted
//                          (the client's admin too), and their order users marked deleted
//   remove_client_domains  every domain but our sub-domain removed; our admin secured
//                          (a password only the system knows) and the pool made available
// At every moment one admin the system can act through exists: the client's admin until
// the switch, our admin after it. Nothing is deleted before the switch, and the account
// the pool runs through is never deleted. Each step is safe to run again after a crash.
//
// A recycle works only on what it set out to remove (readRecycleScope): the order
// domains the task lists (MigrationTask.orderDomainIds). Once every one of them is gone
// and the pool went on without it (made available, or a new client on it), the task has
// nothing left to do and touches nothing: a Retry of it is refused, and a run of it ends
// at once. A live domain of the pool it does not list stops its deleting steps.
// ─────────────────────────────────────────────────────────────────────────────

const norm = (s: string) => s.trim().toLowerCase();
const errMessage = (e: unknown) => (e as Error)?.message ?? String(e);

/** Google's refusal to remove a domain whose users were deleted moments ago (they still count for a few minutes). */
const USERS_STILL_COUNTED = /user still exists in the domain/i;

/** How long the last step waits for Google to show our sub-domain as the primary after the browser changed it. */
const PRIMARY_SHOWN_MAX_MS = 60 * 60 * 1000;

export interface RecycleStepResult {
  status: "done" | "waiting" | "failed";
  message: string;
  shots?: string[];
  /** what the step keeps for its next run */
  data?: Record<string, unknown>;
}

interface Actor {
  actorId?: string;
  actorEmail?: string;
}

export interface WorkspaceDomainRow {
  domain: string;
  isPrimary: boolean;
  verified: boolean;
}

// ── what a recycle owns ─────────────────────────────────────────────────────

/** An order domain of the pool, as a recycle's scope reads it. */
export interface ScopeDomain {
  id: string;
  domain: string;
  status: string;
  orderId: string;
}

/**
 * What a pool recycle (migration task `taskId`) set out to remove, read again on every
 * run:
 *   ownedIds — the order domains it owns: those its orderDomainIds lists (the pool's
 *             live domains when it was queued, and any a later cancel joined), and its
 *             orderDomainId
 *   owned   — those of them still live
 *   others  — the pool's other live order domains: never touched by it (a client placed
 *             on the pool after it, or a record made after it was queued)
 *   movedOn — every domain it owns is gone and the pool went on without it: another
 *             client's domain is on the pool, a client's admin runs it, or it was made
 *             available or taken by a new order after the task was created. Nothing is
 *             left for the task to do, and it must not touch the pool again (`why` says
 *             what happened).
 * Null when the task or its pool is gone.
 */
export interface RecycleScope {
  ownedIds: string[];
  owned: ScopeDomain[];
  others: ScopeDomain[];
  movedOn: boolean;
  why: string | null;
}

export async function readRecycleScope(taskId: string): Promise<RecycleScope | null> {
  const task = await prisma.migrationTask.findUnique({
    where: { id: taskId },
    select: { adminAccountId: true, orderDomainId: true, orderDomainIds: true, createdAt: true },
  });
  if (!task) return null;
  const pool = await prisma.adminAccount.findUnique({ where: { id: task.adminAccountId } });
  if (!pool) return null;
  const ids = new Set([...(task.orderDomainIds ?? []), ...(task.orderDomainId ? [task.orderDomainId] : [])]);
  const live = await prisma.orderDomain.findMany({
    where: { adminAccountId: pool.id, ...LIVE_ORDER_DOMAIN },
    select: { id: true, domain: true, status: true, orderId: true },
    orderBy: { createdAt: "asc" },
  });
  const owned = live.filter((d) => ids.has(d.id));
  const others = live.filter((d) => !ids.has(d.id));
  let why: string | null = null;
  if (owned.length === 0) {
    if (others.length > 0) {
      why = `another client's domain is on the pool now (${others.map((d) => d.domain).slice(0, 5).join(", ")})`;
    } else if (runsAsClientAdmin(pool)) {
      why = `a client's admin (${pool.impersonationEmail}) runs the pool now`;
    } else {
      const since = await prisma.adminPoolEvent.findFirst({
        where: { adminAccountId: pool.id, eventType: { in: ["pool_available", "pool_reclaimed"] }, createdAt: { gt: task.createdAt } },
        orderBy: { createdAt: "desc" },
        select: { eventType: true },
      });
      if (since) {
        why = since.eventType === "pool_reclaimed" ? "a new order took the pool since" : "the pool was made available since";
      }
    }
  }
  return { ownedIds: [...ids], owned, others, movedOn: why !== null, why };
}

/** A recycle's deleting steps stop (nothing deleted) while the pool has live order domains it does not own. */
function othersOnPool(others: ScopeDomain[], what: string): RecycleStepResult {
  const names = others.map((d) => d.domain).slice(0, 5).join(", ");
  return {
    status: "failed",
    message: `${names} ${others.length === 1 ? "is a live domain" : "are live domains"} of this pool that this recycle did not set out to remove (recorded after it was queued, or a client placed on the pool since), so ${what}. If ${others.length === 1 ? "it belongs" : "they belong"} to the client being recycled, cancel ${others.length === 1 ? "it" : "them"} (the recycle then removes ${others.length === 1 ? "it" : "them"} too) and press Retry on this task.`.slice(0, 1000),
  };
}

/** The workspace's domains, read acting as `runAs` (domains.list: domains.get answers 403 for a domain another Workspace holds). */
export async function listWorkspaceDomains(runAs: string, customerId: string | null): Promise<WorkspaceDomainRow[]> {
  const res = await callGoogleApi(runAs, ({ directory }) =>
    directory.domains.list({ customer: customerId ?? "my_customer" }),
  );
  return (res.data.domains ?? [])
    .filter((d) => !!d.domainName)
    .map((d) => ({ domain: norm(d.domainName!), isPrimary: d.isPrimary === true, verified: d.verified === true }));
}

// ── the cancel's choice, before anything is queued ──────────────────────────

export type RecycleSubdomainPick =
  | {
      ok: true;
      sub: string;
      /** the sub-domain is in the workspace already (reused) */
      inWorkspace: boolean;
      verified: boolean;
      primary: boolean;
    }
  | { ok: false; reason: string };

/**
 * The sub-domain a recycle of `admin`'s workspace uses: a sub-domain of ours already in
 * the workspace (the primary one first, then a verified one), else a new one from an
 * active System Domain (resolveSystemSubdomain). A sub-domain that still has to be
 * verified needs its DNS zone live in one of our DNS accounts (Settings → DNS accounts). Reads
 * the workspace's domains acting as the pool's admin: a Google failure is thrown (the
 * caller says plainly when Google refused that account).
 */
export async function pickRecycleSubdomain(admin: AdminAccount): Promise<RecycleSubdomainPick> {
  const domains = await listWorkspaceDomains(admin.impersonationEmail, admin.customerId);
  const ours: WorkspaceDomainRow[] = [];
  for (const d of domains) {
    if ((await ourSystemDomainOf(d.domain))?.sub) ours.push(d);
  }
  const reuse = ours.find((d) => d.isPrimary) ?? ours.find((d) => d.verified) ?? ours[0];
  if (reuse) {
    if (reuse.verified) return { ok: true, sub: reuse.domain, inWorkspace: true, verified: true, primary: reuse.isPrimary };
    const zone = await checkZone(reuse.domain);
    if (zone.state !== "active") {
      return {
        ok: false,
        reason: `The recycle would reuse ${reuse.domain}, our sub-domain already in this workspace, but it is not verified and ${zoneNotLive(zone)}. Fix that first; nothing was deleted.`,
      };
    }
    return { ok: true, sub: reuse.domain, inWorkspace: true, verified: false, primary: reuse.isPrimary };
  }
  const sub = await resolveSystemSubdomain(admin);
  if (!sub) {
    return {
      ok: false,
      reason:
        "The recycle needs a sub-domain of ours to become this workspace's primary domain, and there is no active System Domain whose DNS zone is live in one of our DNS accounts (Settings → DNS accounts). Add one first; nothing was deleted.",
    };
  }
  const zone = await checkZone(sub);
  if (zone.state !== "active") {
    return {
      ok: false,
      reason: `The recycle needs ${sub}, but ${zoneNotLive(zone)}. Fix that first; nothing was deleted.`,
    };
  }
  return { ok: true, sub, inWorkspace: false, verified: false, primary: false };
}

/** Why a zone the recycle needs is not live, in a few words for staff. */
function zoneNotLive(zone: ZoneCheck): string {
  switch (zone.state) {
    case "pending":
      return `its DNS zone ${zone.zoneName} in ${describeAccount(zone.account)} is not live yet (${zone.zoneStatus})`;
    case "missing":
      return "its DNS zone is in none of our DNS accounts (Settings → DNS accounts)";
    case "not_configured":
      return "no DNS account is set up (Settings → DNS accounts)";
    case "error":
      return `its DNS zone could not be checked (${zone.error})`;
    default:
      return `its DNS zone is not live (${zone.state})`;
  }
}

// ── prepare ─────────────────────────────────────────────────────────────────

/** Step "prepare": our sub-domain in the workspace with its verification TXT (done at once when it is there and verified). */
export async function recyclePrepare(admin: AdminAccount, sub: string): Promise<RecycleStepResult> {
  const there = (await listWorkspaceDomains(admin.impersonationEmail, admin.customerId)).find((d) => d.domain === norm(sub));
  if (there?.verified) {
    return { status: "done", message: `${sub} is already in the workspace and verified` };
  }
  const r = await ensureSubdomainAddedAndTxt(admin, sub);
  if (r === "no_dns") {
    return { status: "failed", message: "No DNS account is set up (Settings → DNS accounts), so the verification TXT can't be published" };
  }
  if (r === "no_zone") {
    return {
      status: "failed",
      message: `The DNS zone for ${sub} is in none of our DNS accounts (Settings → DNS accounts), so the verification TXT can't be published`,
    };
  }
  return { status: "done", message: `${sub} added + verification TXT live` };
}

// ── make_primary (and the primary swap's verify_swap) ───────────────────────

/**
 * Make `sub` the workspace's primary domain with the browser automation, signed in as
 * the pool's console account (consoleEmail, else the stored admin) with its stored
 * password. Done at once when it is primary already. "waiting" while Google does not
 * offer the sub-domain yet (not verified). `recycle`: a pool recycle, whose failures say
 * what staff can do.
 */
export async function makeSubdomainPrimary(
  admin: AdminAccount,
  sub: string,
  opts: { recycle?: boolean } = {},
): Promise<RecycleStepResult> {
  if (await isDomainPrimary(admin, sub)) return { status: "done", message: "already primary" };
  const login = admin.consoleEmail || admin.impersonationEmail;
  if (opts.recycle && !(admin.consolePassword || admin.password)) {
    return {
      status: "failed",
      message: `The system signs in to the Admin console as ${login} to make ${sub} the primary domain, but no password is saved for it: enter it in Edit pool (Password), then press Retry on this task. Or make ${sub} the primary domain by hand (Account > Domains > Manage domains) and press Retry. Nothing was deleted.`,
    };
  }
  const proxy = await pickProxyForAdmin(admin.id);
  const res = await verifyAndMakePrimaryForAdmin(admin.id, sub, proxy);
  if (res.status === "swapped") return { status: "done", message: res.message, shots: res.shots };
  if (res.status === "waiting_verification") return { status: "waiting", message: res.message, shots: res.shots };
  // "blocked" | "error"
  const byHand = opts.recycle
    ? ` If this keeps failing, sign in to this workspace's Admin console as ${login} and make ${sub} the primary domain by hand (Account > Domains > Manage domains), then press Retry on this task. Nothing was deleted.`
    : "";
  return { status: "failed", message: `${res.message}${byHand}`.slice(0, 1000), shots: res.shots };
}

// ── clear_client ────────────────────────────────────────────────────────────

/**
 * Step "clear_client", under the pool's lock: acting as our admin (it must run the pool
 * on `sub` already), every other super admin is made a regular user, then every account
 * that is not on our sub-domain is deleted by its Google id (the client's former admin
 * too), and the order users of the domains this recycle owns whose accounts are gone are
 * marked deleted. Our admin and the account the pool runs through are never touched.
 * Accounts on our sub-domain are left to the cleanup when the pool goes back to
 * available. Nothing is deleted while the pool has a live order domain this recycle does
 * not own (readRecycleScope), nor once the pool went on without it.
 */
export async function clearClientForRecycle(
  poolId: string,
  ctx: { taskId: string; sub: string; actor: Actor },
): Promise<RecycleStepResult> {
  const locked = await withPoolLock(poolId, () => clearClientLocked(poolId, ctx));
  if (!locked.acquired) {
    return { status: "waiting", message: "Another job is changing who runs this pool right now; trying again shortly" };
  }
  return locked.value;
}

async function clearClientLocked(poolId: string, ctx: { taskId: string; sub: string; actor: Actor }): Promise<RecycleStepResult> {
  const pool = await prisma.adminAccount.findUnique({ where: { id: poolId } });
  if (!pool) return { status: "failed", message: "Pool not found" };
  const sub = norm(ctx.sub);
  // read under the lock: what this recycle owns, and whether the pool went on without it
  const scope = await readRecycleScope(ctx.taskId);
  if (!scope) return { status: "failed", message: "This task or its pool is gone" };
  if (scope.movedOn) {
    return { status: "done", message: `Nothing left to do, nothing deleted: every domain this recycle set out to remove is gone and ${scope.why}.` };
  }
  if (scope.others.length > 0) return othersOnPool(scope.others, "no account was deleted");
  if (!operatorOnSubdomain(pool) || recycledSubdomain(pool) !== sub) {
    return {
      status: "failed",
      message: `Our admin does not run this pool on ${sub} yet (it runs through ${pool.impersonationEmail}), so nothing is deleted.`,
    };
  }
  const operator = norm(pool.impersonationEmail);
  const ourId = pool.operatorGoogleId;
  const ours = (email: string, id?: string) => email === operator || isRunAsEmail(pool, email) || (!!ourId && id === ourId);

  let accounts: Map<string, { isAdmin: boolean; id?: string }>;
  try {
    accounts = await listWorkspaceAccounts(operator, pool.customerId);
  } catch (e) {
    return {
      status: "failed",
      message: `Google could not be read through our admin ${operator} (${errMessage(e)}); nothing was deleted, tried again.`.slice(0, 1000),
    };
  }

  // 1. No other account keeps super admin rights: none of them can change our admin.
  const demoted: string[] = [];
  const refused: string[] = [];
  for (const [email, a] of accounts) {
    if (!a.isAdmin || ours(email, a.id)) continue;
    await assertPoolLockHeld(pool.id);
    try {
      await callGoogleApi(operator, ({ directory }) =>
        directory.users.makeAdmin({ userKey: a.id ?? email, requestBody: { status: false } }),
      );
      demoted.push(email);
    } catch (e) {
      if (googleStatus(e) !== 404) refused.push(`${email}: ${errMessage(e)}`);
    }
  }
  if (demoted.length > 0) {
    await recordPoolEvent({
      adminAccountId: pool.id,
      eventType: "client_admins_demoted",
      adminEmail: operator,
      detail: `Our admin ${operator} runs the pool now, so these super admins of the client were made regular users before they are deleted: ${demoted.join(", ")}.`.slice(0, 1000),
    });
  }
  if (refused.length > 0) {
    return {
      status: "failed",
      message: `Google refused to take super admin rights from ${refused.join("; ")}. Nothing was deleted yet; the system tries again.`.slice(0, 1000),
    };
  }
  // the password the switch gave our admin, acting as the client's admin, is known only to us now
  await noteRestoredPasswordTrusted(pool);

  // 2. Every account that is not on our sub-domain goes, by its Google id.
  const deleted: string[] = [];
  const errors: string[] = [];
  for (const [email, a] of accounts) {
    if (ours(email, a.id) || isOnDomain(email, sub)) continue;
    await assertPoolLockHeld(pool.id);
    const gone = await deleteAccount(operator, a.id ?? email, { demote: false });
    forgetGoogleClient(email);
    if (gone.ok) deleted.push(email);
    else errors.push(`${email}: ${gone.error}`);
  }

  // 3. Our records: every live domain this recycle owns is being cancelled (its users are
  //    gone; the next step removes it), and the order users of those domains whose
  //    accounts are gone are deleted (the client's admin too).
  await prisma.orderDomain.updateMany({
    where: { id: { in: scope.ownedIds }, adminAccountId: pool.id, ...LIVE_ORDER_DOMAIN, status: { notIn: ["cancelled", "cancelling"] } },
    data: { status: "cancelling" },
  });
  const gone = new Set(deleted);
  const rows = await prisma.orderUser.findMany({
    where: { adminAccountId: pool.id, orderDomainId: { in: scope.ownedIds }, status: { not: "deleted" } },
    select: { id: true, email: true, orderId: true },
  });
  const settled = rows.filter((u) => {
    const e = norm(u.email);
    return gone.has(e) || (!accounts.has(e) && !isOnDomain(e, sub) && !ours(e));
  });
  if (settled.length > 0) {
    await prisma.orderUser.updateMany({
      where: { id: { in: settled.map((u) => u.id) }, status: { not: "deleted" } },
      data: { status: "deleted", deletedAt: new Date(), errorMessage: null },
    });
    for (const u of settled) {
      await writeAudit({
        eventType: "order_user.cancelled",
        actorType: ctx.actor.actorId || ctx.actor.actorEmail ? "staff" : "system",
        actorId: ctx.actor.actorId,
        actorEmail: ctx.actor.actorEmail,
        targetType: "order_user",
        targetId: u.id,
        targetLabel: u.email,
        adminAccountId: pool.id,
        payload: { orderId: u.orderId, reason: "deleted by the recycle of the client's workspace" },
      });
    }
  }
  if (deleted.length > 0) {
    await recordPoolEvent({
      adminAccountId: pool.id,
      eventType: "client_users_deleted",
      adminEmail: operator,
      detail: `Every account of the client was deleted, acting as our admin ${operator} (${deleted.length}): ${deleted.join(", ")}.`.slice(0, 1000),
    });
  }
  const counts = `${deleted.length} account(s) of the client deleted${deleted.length > 0 ? ` (${deleted.slice(0, 10).join(", ")}${deleted.length > 10 ? ", …" : ""})` : ""}; ${settled.length} order user(s) marked deleted`;
  if (errors.length > 0) {
    return { status: "failed", message: `${counts}; still left: ${errors.join("; ")}`.slice(0, 1000) };
  }
  return { status: "done", message: counts.slice(0, 1000) };
}

// ── remove_client_domains ───────────────────────────────────────────────────

/**
 * Step "remove_client_domains": acting as our admin, every domain but our sub-domain is
 * removed: first the ones no order of the pool records (the client added them by hand),
 * then the live order domains this recycle owns (readRecycleScope), each finalized
 * (cancelled, audited, its order's status refreshed). The last one secures our admin (a
 * password only the system knows, no other super admin; poolSecure.service.ts) and marks
 * the pool available. "waiting" while Google still counts the users deleted moments ago,
 * or still shows the client's domain as primary after the browser changed it; another
 * job holding the pool's lock is waited for too.
 * Nothing is removed while the pool has a live order domain this recycle does not own,
 * or when the pool's own sub-domain is recorded as one of the client's domains. Once
 * every domain it owns is gone and the pool went on without it (made available, a new
 * client on it), the step is done at once, without a Google call.
 */
export async function removeClientDomainsForRecycle(
  poolId: string,
  ctx: { taskId: string; sub: string; actor: Actor; stepData?: Record<string, unknown> },
): Promise<RecycleStepResult> {
  const pool = await prisma.adminAccount.findUnique({ where: { id: poolId } });
  if (!pool) return { status: "failed", message: "Pool not found" };
  const sub = norm(ctx.sub);
  const data = { ...(ctx.stepData ?? {}) };
  const scope = await readRecycleScope(ctx.taskId);
  if (!scope) return { status: "failed", message: "This task or its pool is gone", data };
  if (scope.movedOn) {
    return { status: "done", message: `Nothing left to do, nothing removed: every domain this recycle set out to remove is gone and ${scope.why}.` };
  }
  if (scope.others.length > 0) return { ...othersOnPool(scope.others, "no domain was removed"), data };
  // the sub-domain stays the workspace primary: a record of it is never removed in Google
  const ownSub = scope.owned.find((d) => norm(d.domain) === sub);
  if (ownSub) {
    return {
      status: "failed",
      message: `${sub}, the sub-domain of ours this recycle made the workspace primary, is recorded as one of the client's domains (order domain ${ownSub.id.slice(0, 8)}), so no domain was removed: Google never removes the primary domain. This pool looks like one of ours recorded as a client's workspace. Check the pool's records before pressing Retry.`,
      data,
    };
  }
  if (!operatorOnSubdomain(pool) || recycledSubdomain(pool) !== sub) {
    return {
      status: "failed",
      message: `Our admin does not run this pool on ${sub} yet (it runs through ${pool.impersonationEmail}), so no domain is removed.`,
      data,
    };
  }
  const operator = pool.impersonationEmail;
  /** wait (no attempt used) since the first time this was seen, for up to `max` */
  const waitFor = (key: string, max: number, message: string, after: string): RecycleStepResult => {
    const seen = typeof data[key] === "string" ? Date.parse(data[key] as string) : NaN;
    const since = Number.isFinite(seen) ? seen : Date.now();
    if (Date.now() - since < max) {
      return { status: "waiting", message, data: { ...data, [key]: new Date(since).toISOString() } };
    }
    return { status: "failed", message: after, data };
  };

  let domains: WorkspaceDomainRow[];
  try {
    domains = await listWorkspaceDomains(operator, pool.customerId);
  } catch (e) {
    return { status: "failed", message: `Google could not be read through our admin ${operator} (${errMessage(e)}); tried again.`.slice(0, 1000), data };
  }
  const primary = domains.find((d) => d.isPrimary);
  if (primary && primary.domain !== sub) {
    return waitFor(
      "primarySeenSince",
      PRIMARY_SHOWN_MAX_MS,
      `Google still shows ${primary.domain} as the workspace's primary domain (a primary change takes a few minutes to show), so it is not removed yet; tried again shortly.`,
      `${primary.domain} is still the workspace's primary domain, so Google won't remove it. Sign in to this workspace's Admin console as our admin ${operator} and make ${sub} the primary domain again (Account > Domains > Manage domains), then press Retry on this task.`,
    );
  }

  // 1. Domains no live order of the pool records (every live one is this recycle's).
  const live = scope.owned;
  const recorded = new Set(live.map((d) => norm(d.domain)));
  const settling: string[] = [];
  const errors: string[] = [];
  const removed: string[] = [];
  for (const d of domains) {
    if (d.domain === sub || recorded.has(d.domain)) continue;
    const purge = await purgeDomainUsers(pool, d.domain);
    try {
      await callGoogleApi(operator, ({ directory }) =>
        directory.domains.delete({ customer: pool.customerId ?? "my_customer", domainName: d.domain }),
      );
      removed.push(d.domain);
      await recordPoolEvent({
        adminAccountId: pool.id,
        eventType: "domain_removed",
        clientLabel: d.domain,
        detail: `${d.domain}, a domain of the client no order of ours records, was removed from the workspace.`,
      });
    } catch (e) {
      if (googleStatus(e) === 404) continue;
      const message = errMessage(e);
      if (purge.errors.length === 0 && USERS_STILL_COUNTED.test(message)) settling.push(d.domain);
      else errors.push(`${d.domain}: ${[message, ...purge.errors].join("; ")}`);
    }
  }
  if (errors.length > 0) {
    return { status: "failed", message: `Google did not remove ${errors.join("; ")}`.slice(0, 1000), data };
  }
  const settlingWait = (list: string[]) =>
    waitFor(
      "usersSettlingSince",
      USERS_SETTLING_MAX_MS,
      `Google has not finished deleting the users of ${list.join(", ")} yet (this takes a few minutes after they are deleted), so it did not remove the domain; tried again shortly.`,
      `Google still refuses to remove ${list.join(", ")} although its users were deleted over an hour ago. Check the domain in this workspace's Admin console, then press Retry on this task.`,
    );
  if (settling.length > 0) return settlingWait(settling);

  // 2. The live order domains this recycle owns: removed and finalized; the last one
  //    secures our admin and marks the pool available.
  for (const od of live) {
    if (od.status !== "cancelling") {
      await prisma.orderDomain.updateMany({ where: { id: od.id, removedAt: null, status: { not: "cancelled" } }, data: { status: "cancelling" } });
    }
    const r = await finalizeClientDomainRemoval(od.id, { secureOperator: true, lockPool: true, actor: ctx.actor });
    if (!r.removed) {
      if (r.usersSettling) return settlingWait([od.domain]);
      return { status: "failed", message: (r.error ?? `${od.domain} was not removed`).slice(0, 1000), data };
    }
    if (r.busy) {
      return { status: "waiting", message: "Domains removed; another job is changing who runs this pool right now, so making it available is tried again shortly", data };
    }
    if (r.notIdle) return { status: "failed", message: r.notIdle.slice(0, 1000), data };
  }

  // 3. Nothing recorded was left to remove (a run that stopped after the last removal):
  //    finish what follows it, from the domain of this recycle removed last.
  let now = await prisma.adminAccount.findUniqueOrThrow({ where: { id: pool.id } });
  const lastRemoved = await prisma.orderDomain.findFirst({
    where: { id: { in: scope.ownedIds }, removedAt: { not: null } },
    orderBy: { removedAt: "desc" },
    select: { id: true },
  });
  if (!(now.isPlaceholder && now.idleSince) && lastRemoved) {
    const r = await settleRemovedDomain(lastRemoved.id, { secureOperator: true, lockPool: true, actor: ctx.actor, refreshCounts: false });
    if (r.busy) return { status: "waiting", message: "Another job is changing who runs this pool right now, so making it available is tried again shortly", data };
    if (r.notIdle) return { status: "failed", message: r.notIdle.slice(0, 1000), data };
    now = await prisma.adminAccount.findUniqueOrThrow({ where: { id: pool.id } });
  }
  if (!(now.isPlaceholder && now.idleSince)) {
    return {
      status: "failed",
      message: "The client's domains are removed, but the pool is not marked available: our records still show something of a client on it (see the pool's page). Press Retry once that is dealt with.",
      data,
    };
  }

  // 4. The stored facts follow Google (best effort): the audit's users and domains, and
  //    the seat count, so the pool is offered with what it really holds.
  await auditPool(pool.id).catch((e) => logger.warn({ err: e, adminAccountId: pool.id }, "audit after a recycle failed"));
  await syncAdminLicense(pool.id).catch((e) => logger.warn({ err: e, adminAccountId: pool.id }, "license sync after a recycle failed"));

  const extra = removed.length > 0 ? ` ${removed.join(", ")} (not in our records) removed too.` : "";
  return { status: "done", message: `The client's domains are removed; our admin ${operator} is secured and the pool is available for a new client.${extra}` };
}
