import { randomInt } from "node:crypto";
import type { AdminAccount } from "@prisma/client";
import type { admin_directory_v1 } from "googleapis";
import { prisma } from "../../lib/database.js";
import { callGoogleApi, forgetGoogleClient } from "../../lib/googleApiClient.js";
import { logger } from "../../lib/logger.js";
import { generateTemporaryPassword } from "../../lib/passwords.js";
import { LockLostError, assertLockHeld, currentLease, lockHeldNow, withRedisLock, type Lease, type LockResult } from "../../lib/redisLock.js";
import { writeAudit } from "../audit/audit.service.js";
import { taskKindOf, type MigrationTaskKind } from "../migrations/migrationKinds.js";
import { recordPoolEvent, recordPoolEventOnce } from "./poolEvent.service.js";
import {
  ACCESS_PROBLEMS,
  classifyAccessError,
  googleStatus,
  isOnDomain,
  isRecycledPool,
  isRunAsEmail,
  operatorOnSubdomain,
  recycledSubdomain,
  runsAsClientAdmin,
  type AccessStatus,
} from "./poolOperator.js";

// ─────────────────────────────────────────────────────────────────────────────
// Handing a recycled pool to its client and back (see poolOperator.ts).
//
// Placement: once the client's designated admin exists, is a super-admin and the
// system can act through it, the pool's impersonationEmail switches to that admin,
// then our operator is demoted and deleted, acting as the client's admin. Deleting is
// the only way to free its seat while the workspace has automatic licensing on. From
// then on the system works only through the client's admin.
//
// Cancel (the "restore_operator" step of a client_handback migration task): acting
// as the client's admin, a fresh account for our operator is created on the
// sub-domain (the same address when Google allows), made super-admin, and once the
// system can act through it, it gets a new password and impersonationEmail switches
// back to it. Only then are the client's users and domains removed (the later steps
// of the task). An account at our operator's address that this hand-back did not
// create is never taken over: the client could have made it, with a password,
// sessions or recovery details of its own. Only when Google says the client's admin can
// no longer act (an access problem; a call that merely failed is tried again) does the
// hand-back act through another admin of the client on record, else through a way-in
// account staff made by hand after the system asked for one (Google's creationTime shows
// it); a way-in is deleted once our operator is back, or only made a regular user while
// the client keeps other domains on the pool.
//
// Recycle (the "bring_operator" step of a pool_recycle migration task, the cancel of a
// client's own workspace): the same as the hand-back's first step, on the sub-domain the
// task added and made primary, at <local part of the client's admin>@<sub>. The switch
// also stores the sub-domain on the pool (placeholderDomain, and as its domain, with our
// admin as its primary email): from then on it is a recycled pool of ours. Only then are
// the client's users and domains removed.
//
// Every change of who runs a pool happens under a per-pool lock, so a placement, a
// hand-back and a cancel never interleave on one pool.
// ─────────────────────────────────────────────────────────────────────────────

const norm = (s: string) => s.trim().toLowerCase();
const errMessage = (e: unknown) => (e as Error)?.message ?? String(e);

// ── the pool lock ────────────────────────────────────────────────────────────

/** How long a staff request (a cancel) waits for a pool another job is working on. */
export const POOL_LOCK_WAIT_MS = Number(process.env.POOL_LOCK_WAIT_MS) || 20_000;

const poolLockKey = (adminAccountId: string) => `pool-lock:${adminAccountId}`;

/**
 * Run `fn` holding this pool's lock, or return { acquired: false } when another job
 * keeps it longer than waitMs (default: give up at once). The lock lives in Redis, so
 * its holder keeps no database connection while it talks to Google; it is released
 * when `fn` ends, or within a minute when its process dies.
 *
 * The holder can lose the lock while it still works (Redis restarted without the key,
 * or was unreachable past the lease). So before each irreversible step (a switch of who
 * runs the pool, a create or delete in Google) the holder calls assertPoolLockHeld; when
 * the lock was lost it stops there, and this returns { acquired: false } as when another
 * job holds the pool: the rest is left to the next run.
 */
export function withPoolLock<T>(
  adminAccountId: string,
  fn: (lease: Lease) => Promise<T>,
  opts: { waitMs?: number } = {},
): Promise<LockResult<T>> {
  const key = poolLockKey(adminAccountId);
  return withRedisLock(key, fn, { waitMs: opts.waitMs ?? 0 }).catch((e: unknown): LockResult<T> => {
    if (e instanceof LockLostError && e.key === key) {
      logger.warn({ adminAccountId }, "pool lock lost while its holder worked; it stopped before its next change");
      return { acquired: false };
    }
    throw e;
  });
}

/**
 * Throws LockLostError (withPoolLock then returns { acquired: false }) when the caller
 * runs under this pool's lock and has lost it since. Call it right before each
 * irreversible step under the lock. Outside withPoolLock it does nothing.
 */
export function assertPoolLockHeld(adminAccountId: string): Promise<void> {
  return assertLockHeld(poolLockKey(adminAccountId));
}

/** True when the current async call holds this pool's lock (it is not re-entrant). */
export function holdsPoolLock(adminAccountId: string): boolean {
  return currentLease(poolLockKey(adminAccountId)) !== undefined;
}

/**
 * Whether any job holds this pool's lock right now (one look, for an order's progress);
 * null when Redis does not answer in time.
 */
export function poolLockHeldNow(adminAccountId: string): Promise<boolean | null> {
  return lockHeldNow(poolLockKey(adminAccountId));
}

/** A migration task still working on a pool (see migrationInFlightTask). */
export interface InFlightTask {
  id: string;
  kind: MigrationTaskKind;
  /** pending, running or waiting: it goes on by itself; failed: it waits for staff to press Retry */
  status: string;
  clientDomain: string;
}

/**
 * The migration task still working on this pool, or null: one queued, running or
 * waiting (preferred), else one that failed while its domain is still being cancelled
 * (staff retries it; a pool recycle: any domain it set out to remove, orderDomainIds).
 * No hand-over may happen meanwhile: a hand-back is bringing our admin back, and a
 * primary swap or a recycle needs our admin in charge to finish.
 */
export async function migrationInFlightTask(adminAccountId: string): Promise<InFlightTask | null> {
  const tasks = await prisma.migrationTask.findMany({
    where: { adminAccountId, status: { in: ["pending", "running", "waiting", "failed"] } },
    select: { id: true, status: true, steps: true, orderDomainId: true, orderDomainIds: true, clientDomain: true },
    orderBy: { createdAt: "asc" },
  });
  const view = (t: (typeof tasks)[number]): InFlightTask => ({
    id: t.id,
    kind: taskKindOf(t.steps),
    status: t.status,
    clientDomain: t.clientDomain,
  });
  const open = tasks.find((t) => t.status !== "failed");
  if (open) return view(open);
  for (const t of tasks) {
    const ids = [...new Set([...(t.orderDomainId ? [t.orderDomainId] : []), ...(t.orderDomainIds ?? [])])];
    if (ids.length === 0) continue;
    const cancelling = await prisma.orderDomain.findFirst({
      where: { id: { in: ids }, status: "cancelling", removedAt: null },
      select: { id: true },
    });
    if (cancelling) return view(t);
  }
  return null;
}

/** The kind of migration task still working on this pool, or null (migrationInFlightTask). */
export async function migrationInFlight(adminAccountId: string): Promise<MigrationTaskKind | null> {
  return (await migrationInFlightTask(adminAccountId))?.kind ?? null;
}

// ── reading the workspace ────────────────────────────────────────────────────

export interface AccessProbe {
  ok: boolean;
  status: AccessStatus;
  message: string;
}

/**
 * Can the system act in the workspace through `email` right now? Signs in afresh as
 * that account (domain-wide delegation), makes an admin-only Directory call, and
 * checks the account is a super-admin. Google can take minutes before a new account
 * or a new admin role works.
 */
export async function probeAdminAccess(email: string, customerId: string | null): Promise<AccessProbe> {
  forgetGoogleClient(email);
  try {
    await callGoogleApi(
      email,
      ({ directory }) =>
        directory.users.list({ customer: customerId ?? "my_customer", maxResults: 1, fields: "users(primaryEmail)" }),
      { maxRetries: 1 },
    );
    const me = await callGoogleApi(
      email,
      ({ directory }) => directory.users.get({ userKey: email, fields: "isAdmin,suspended" }),
      { maxRetries: 1 },
    );
    if (me.data.suspended === true) return { ok: false, status: "suspended", message: `${email} is suspended` };
    if (me.data.isAdmin !== true) return { ok: false, status: "not_admin", message: `${email} is not a super admin yet` };
    return { ok: true, status: "ok", message: "" };
  } catch (e) {
    forgetGoogleClient(email);
    const { status, message } = classifyAccessError(e);
    return { ok: false, status, message };
  }
}

/**
 * Every account in the workspace (lowercased address → super-admin flag and Google id),
 * our own included. Google's list can lag a moment behind a delete: an account deleted a
 * second ago may still be listed.
 */
export async function listWorkspaceAccounts(
  runAs: string,
  customerId: string | null,
): Promise<Map<string, { isAdmin: boolean; id?: string }>> {
  const out = new Map<string, { isAdmin: boolean; id?: string }>();
  let pageToken: string | undefined;
  let pages = 0;
  do {
    const res = await callGoogleApi(runAs, ({ directory }) =>
      directory.users.list({
        customer: customerId ?? "my_customer",
        maxResults: 500,
        pageToken,
        fields: "users(primaryEmail,isAdmin,id),nextPageToken",
      }),
    );
    for (const u of res.data.users ?? []) {
      if (u.primaryEmail) out.set(u.primaryEmail.toLowerCase(), { isAdmin: u.isAdmin === true, id: u.id ?? undefined });
    }
    pageToken = res.data.nextPageToken ?? undefined;
    pages += 1;
  } while (pageToken && pages < 40);
  return out;
}

/**
 * The account at `email` (externalIds included: the mark a hand-back stamps; creationTime:
 * when it was made), or null when Google has none (404).
 */
export async function getUserOrNull(actAs: string, email: string): Promise<admin_directory_v1.Schema$User | null> {
  try {
    const res = await callGoogleApi(actAs, ({ directory }) =>
      directory.users.get({
        userKey: email,
        fields: "id,primaryEmail,isAdmin,isDelegatedAdmin,suspended,externalIds,creationTime",
      }),
    );
    return res.data;
  } catch (e) {
    if (googleStatus(e) === 404) return null;
    throw e;
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * The Google user id of `email`, read acting as `actAs`: null only when Google says there
 * is no such account (404). Any other failure is thrown (after two quick retries), with a
 * plain message: a read that failed says nothing about whether the account changed.
 */
async function googleIdAs(actAs: string, email: string): Promise<string | null> {
  for (let attempt = 0; ; attempt++) {
    try {
      return (await getUserOrNull(actAs, email))?.id ?? null;
    } catch (e) {
      if (attempt >= 2) {
        throw new Error(`Google did not answer when the system checked ${email} (${errMessage(e)}); trying again shortly`);
      }
      await sleep(500 * (attempt + 1));
    }
  }
}

/**
 * Delete an account acting as `actAs`, demoting it first unless `demote` is false (a user
 * without admin rights is deleted straight away). An account already gone counts as
 * deleted (`missing`).
 */
export async function deleteAccount(
  actAs: string,
  email: string,
  opts: { demote?: boolean } = {},
): Promise<{ ok: boolean; error?: string; missing?: boolean; status?: number }> {
  if (opts.demote !== false) {
    try {
      await callGoogleApi(actAs, ({ directory }) =>
        directory.users.makeAdmin({ userKey: email, requestBody: { status: false } }),
      );
    } catch (e) {
      if (googleStatus(e) === 404) return { ok: true, missing: true };
      return { ok: false, error: `demote: ${errMessage(e)}` };
    }
  }
  try {
    await callGoogleApi(actAs, ({ directory }) => directory.users.delete({ userKey: email }));
  } catch (e) {
    if (googleStatus(e) === 404) return { ok: true, missing: true };
    return { ok: false, error: `delete: ${errMessage(e)}`, status: googleStatus(e) };
  }
  return { ok: true };
}

// ── placement: the hand-over ─────────────────────────────────────────────────

/**
 * Journal entries about a pool's hand-over, with the entries that end each state, so
 * recordPoolEventOnce journals a state again when it comes back (a second client the
 * same day). The state itself is kept on the pool row, never read from the journal:
 *   operatorRemovalPending — a hand-over still has to delete our operator (the account
 *     whose Google id is operatorGoogleId); written in the same update as the switch,
 *     cleared once Google confirms the delete (or no longer has that account)
 *   a hand-over is due — our operator runs a pool the client holds (sweepRecycledPools)
 */
export const HANDOVER_WAIT_EVENTS = ["client_admin_waiting", "operator_handed_over", "operator_restored", "operator_created", "handover_reverted", "pool_available"];
export const LEFTOVER_EVENTS = ["operator_remove_failed", "operator_removed", "operator_handed_over", "operator_restored", "operator_created", "handover_reverted"];

/** Order statuses that end an order (CLOSED_ORDER_STATUSES in orderProvisioningEngine.ts). */
const CLOSED_ORDERS = ["cancelled", "deleted"] as const;

export interface HandOverResult {
  /** the pool runs through the client's admin now */
  handedOver: boolean;
  /** our operator is gone from Google (deleted now, or gone already) */
  operatorRemoved: boolean;
  /** why the pool was not handed over (our operator still runs it) */
  reason?: string;
}

/**
 * Our operator's account in the workspace, read acting as `actAs`. It is ours only when
 * that is provable: with a recorded Google id (operatorGoogleId), the account with that
 * id (looked up by id, so a rename is followed); with none recorded yet (a placement the
 * previous build started), the account whose primary address is our operator's, unless
 * it is `exceptId`'s (the client's admin). Anything else Google has at the address (an
 * account the client made there after deleting ours, or an alias of another account) is
 * `other`, never ours. Throws when Google did not answer.
 */
async function findOurOperator(
  actAs: string,
  operator: string,
  knownId: string | null,
  exceptId: string | null,
): Promise<{ ours: admin_directory_v1.Schema$User | null; other: admin_directory_v1.Schema$User | null }> {
  if (knownId) {
    const byId = await getUserOrNull(actAs, knownId);
    if (byId?.id === knownId && byId.id !== exceptId) return { ours: byId, other: null };
    // not found by its id: at its address it still counts, but only with that same id
    const there = await getUserOrNull(actAs, operator);
    if (there?.id === knownId) return { ours: there, other: null };
    return { ours: null, other: there };
  }
  const there = await getUserOrNull(actAs, operator);
  if (there?.id && norm(there.primaryEmail ?? "") === operator && there.id !== exceptId) return { ours: there, other: null };
  return { ours: null, other: there };
}

/**
 * Placement: the system now works through the client's admin. Called under the pool
 * lock, once the client's admin is a super-admin the system can act through (I1).
 *
 * First our operator's account is found through the client's admin (findOurOperator: by
 * its recorded Google id, never just by its address). Then one compare-and-set write
 * switches impersonationEmail to the client's admin (our operator's address stays in
 * placeholderEmail for the hand-back, and its sign-in details are cleared: nobody signs
 * in as it any more) and records the pending removal (operatorRemovalPending,
 * operatorGoogleId) — only if the pool is still run by our operator and not idle, as the
 * caller found it. Then our operator is demoted and deleted by its Google id, acting as
 * the client's admin. A delete that fails is tried again at once, then by the sweep,
 * which finds the pending removal on the pool row even when this process died right
 * after the switch.
 *
 * When our operator is no longer in the workspace (the client deleted it, say while it
 * was back beside the client's admin after a partial cancel), the pool is handed over
 * with nothing to remove. An account the client put at our operator's address, or an
 * alias there, is never ours: it is left alone, journaled, and its id is never recorded
 * as our operator's.
 *
 * Nothing changes (handedOver false, with the reason) when the client's admin is no
 * longer the admin of a live domain of the pool, a migration task is open on it, our
 * operator can't be looked up, or the pool changed meanwhile. A lost pool lock stops it
 * (LockLostError, see withPoolLock).
 */
export async function handOverPool(pool: AdminAccount, clientAdmin: string): Promise<HandOverResult> {
  const operator = norm(pool.impersonationEmail);
  const admin = norm(clientAdmin);
  const no = (reason: string): HandOverResult => ({ handedOver: false, operatorRemoved: false, reason });
  if (!operatorOnSubdomain(pool) || admin === operator) return no(`our admin does not run this pool, so it can't be handed to ${admin}`);

  // The caller decided on a pool it read earlier: a cancel or a recycle may have come since.
  const live = await prisma.orderUser.findFirst({
    where: {
      adminAccountId: pool.id,
      email: { equals: admin, mode: "insensitive" },
      isWorkspaceAdmin: true,
      status: { not: "deleted" },
      orderDomain: { status: { notIn: ["cancelling", "cancelled"] }, removedAt: null },
      order: { status: { notIn: [...CLOSED_ORDERS] } },
    },
    select: { id: true },
  });
  if (!live) return no(`${admin} is no longer the admin of a live domain of this pool`);
  const inFlight = await migrationInFlight(pool.id);
  if (inFlight) return no(`a ${inFlight === "client_handback" ? "cancel" : "recycle"} (migration task) is running on this pool`);

  // 1. Our operator's account, read through the client's admin: only that very account
  //    (by its Google id) is ever deleted, now or by a later sweep.
  // (read afresh: the caller's row may predate recordOperatorGoogleId)
  const knownId =
    (await prisma.adminAccount.findUnique({ where: { id: pool.id }, select: { operatorGoogleId: true } }))?.operatorGoogleId ?? null;
  let account: admin_directory_v1.Schema$User | null;
  let other: admin_directory_v1.Schema$User | null;
  try {
    const exceptId = knownId ? null : ((await getUserOrNull(admin, admin))?.id ?? null);
    ({ ours: account, other } = await findOurOperator(admin, operator, knownId, exceptId));
  } catch (e) {
    return no(`our admin ${operator} could not be looked up through ${admin}: ${errMessage(e)}`);
  }
  const operatorId = account ? (account.id ?? null) : null;
  if (account && !operatorId) return no(`Google did not give the id of our admin ${operator}`);
  // where Google has our operator now (it may have been renamed meanwhile)
  const operatorNow = account ? norm(account.primaryEmail ?? operator) : operator;
  if (account && operatorNow === admin) {
    return no(`our admin's account (Google id ${operatorId}) is ${admin} now, so the pool can't be handed to it`);
  }

  // 2. The switch, with the pending removal, in one compare-and-set write.
  await assertPoolLockHeld(pool.id);
  const switched = await prisma.adminAccount.updateMany({
    where: { id: pool.id, impersonationEmail: pool.impersonationEmail, isPlaceholder: false, idleSince: null },
    data: {
      impersonationEmail: admin,
      placeholderEmail: operator,
      consoleEmail: null,
      password: null,
      consolePassword: null,
      operatorRemovalPending: operatorId !== null,
      ...(operatorId ? { operatorGoogleId: operatorId } : {}),
    },
  });
  if (switched.count === 0) return no("the pool changed while it was being handed over (a cancel, or another job)");
  const now: AdminAccount = {
    ...pool,
    impersonationEmail: admin,
    placeholderEmail: operator,
    isPlaceholder: false,
    idleSince: null,
    consoleEmail: null,
    password: null,
    consolePassword: null,
    operatorRemovalPending: operatorId !== null,
    operatorGoogleId: operatorId ?? knownId,
  };

  // 3. Our operator goes, acting as the client's admin: that frees its seat.
  if (!operatorId) {
    const there = other ? norm(other.primaryEmail ?? operator) : null;
    const foreign = !other
      ? ""
      : there && there !== operator
        ? ` ${operator} is now an alias of ${there}, an account of the client: left alone.`
        : ` The account now at ${operator} is not ours (another Google id): the client made it, so it is left alone.`;
    await recordPoolEvent({
      adminAccountId: pool.id,
      eventType: "operator_handed_over",
      adminEmail: admin,
      detail: `The system now works through the client's admin ${admin}. Our admin ${operator} was no longer in the workspace; it comes back when the client is cancelled.${foreign}`.slice(0, 1000),
    });
    return { handedOver: true, operatorRemoved: true };
  }
  await assertPoolLockHeld(pool.id);
  const removal = await deleteAccount(admin, operatorId);
  forgetGoogleClient(operatorNow);
  forgetGoogleClient(operator);
  if (removal.ok) await clearRemovalPending(pool.id, operatorId);
  await recordPoolEvent({
    adminAccountId: pool.id,
    eventType: "operator_handed_over",
    adminEmail: admin,
    detail: removal.ok
      ? `The system now works through the client's admin ${admin}. Our admin ${operator} was removed, so its seat is free for the client; it comes back when the client is cancelled.`
      : `The system now works through the client's admin ${admin}. Our admin ${operator} could not be removed yet (${removal.error}); the system tries again every few minutes.`.slice(0, 1000),
  });
  if (removal.ok) return { handedOver: true, operatorRemoved: true };
  // The client's admin stopped working right after the switch (deleted or demoted
  // meanwhile): the pool goes back to our operator, which still works.
  if (isAccessProblem(removal.error) && (await revertHandOver(now))) {
    return no(`the system could not act through ${admin} right after the hand-over, so our admin ${operator} runs the pool again`);
  }
  await removeLeftoverOperatorLocked(now);
  const after = await prisma.adminAccount.findUnique({ where: { id: pool.id }, select: { operatorRemovalPending: true } });
  return { handedOver: true, operatorRemoved: after?.operatorRemovalPending === false };
}

/**
 * Finish a hand-over that has not deleted our operator yet (operatorRemovalPending: the
 * process died right after the switch, or Google refused the delete): while the
 * client's admin runs the pool and no cancel is bringing our operator back, look up the
 * account the hand-over left by its Google id (operatorGoogleId), acting as the client's
 * admin, and demote and delete it. An account someone else made at our operator's
 * address is never touched. The pending removal is cleared once Google confirms the
 * delete, or no longer has that account. Under the pool's lock.
 * (`opts.known` is no longer used: the pool row says whether a removal is pending.)
 */
export async function removeLeftoverOperatorLocked(
  pool: AdminAccount,
  _opts: { known?: boolean } = {},
): Promise<"none" | "removed" | "failed"> {
  if (!pool.operatorRemovalPending || !runsAsClientAdmin(pool) || !pool.placeholderEmail) return "none";
  const operator = norm(pool.placeholderEmail);
  const clientAdmin = norm(pool.impersonationEmail);
  // Never the account the pool runs through (I2), nor one a hand-back is bringing back.
  if (isRunAsEmail(pool, operator) || (await migrationInFlight(pool.id))) return "none";
  if (!pool.operatorGoogleId) {
    await clearRemovalPending(pool.id, null);
    await recordPoolEvent({
      adminAccountId: pool.id,
      eventType: "operator_remove_failed",
      adminEmail: operator,
      detail: `Our admin ${operator} may still be in the workspace, holding a seat: the system has no record of its Google id, so it does not delete an account at that address by itself. If ${operator} is still there, delete it in this workspace's Google Admin console.`,
    });
    return "failed";
  }

  // Looked up by its Google id (Google takes the id as the user key), which finds our
  // operator even if it was renamed; else at its address, where it counts only with that
  // same id. An account someone else made at the address is never touched. It is
  // deleted by its Google id, so nothing else at its address can be hit.
  const operatorId = pool.operatorGoogleId;
  let account: admin_directory_v1.Schema$User | null;
  let atAddress: admin_directory_v1.Schema$User | null = null;
  try {
    account = await getUserOrNull(clientAdmin, operatorId);
    if (!account) {
      atAddress = await getUserOrNull(clientAdmin, operator);
      if (atAddress?.id === operatorId) account = atAddress;
    }
  } catch (e) {
    if (isAccessProblem(errMessage(e)) && (await revertHandOver(pool))) return "none";
    await noteRemoveFailed(pool.id, operator, `it could not be looked up through the client's admin ${clientAdmin} (${errMessage(e)})`);
    return "failed";
  }
  if (!account) {
    await clearRemovalPending(pool.id, operatorId);
    await recordPoolEvent({
      adminAccountId: pool.id,
      eventType: "operator_removed",
      adminEmail: operator,
      detail: atAddress
        ? `Our admin ${operator}, left behind by the hand-over, is no longer in the workspace. The account now at that address is not ours (another Google id), so it is kept.`
        : `Our admin ${operator}, left behind by the hand-over, is no longer in the workspace.`,
    });
    return "none";
  }
  const now = norm(account.primaryEmail ?? operator);
  if (isRunAsEmail(pool, now)) {
    // our operator's account is the one the pool runs through now (I2): never deleted
    await clearRemovalPending(pool.id, operatorId);
    return "none";
  }
  await assertPoolLockHeld(pool.id);
  const removal = await deleteAccount(clientAdmin, operatorId);
  forgetGoogleClient(operator);
  forgetGoogleClient(now);
  if (removal.ok) {
    await clearRemovalPending(pool.id, operatorId);
    await recordPoolEvent({
      adminAccountId: pool.id,
      eventType: "operator_removed",
      adminEmail: operator,
      detail: `Our admin ${operator}${now !== operator ? ` (renamed ${now} meanwhile)` : ""}, left in the workspace by the hand-over to ${clientAdmin}, was removed; its seat is free for the client.`,
    });
    return "removed";
  }
  if (isAccessProblem(removal.error) && (await revertHandOver(pool))) return "none";
  await noteRemoveFailed(pool.id, operator, removal.error ?? "Google refused");
  return "failed";
}

/** removeLeftoverOperatorLocked under the pool's lock ("busy" when another job holds it). */
export async function removeLeftoverOperator(adminAccountId: string): Promise<"none" | "removed" | "failed" | "busy"> {
  const locked = await withPoolLock(adminAccountId, async () => {
    const pool = await prisma.adminAccount.findUnique({ where: { id: adminAccountId } });
    if (!pool) return "none" as const;
    return removeLeftoverOperatorLocked(pool);
  });
  return locked.acquired ? locked.value : "busy";
}

/**
 * Record our operator's Google user id while it runs a recycled pool (best effort:
 * nothing changes when Google can't be read). The pool sweep hands a pool over by itself
 * only once this is known, so a placement the previous build started waits for staff.
 */
export async function recordOperatorGoogleId(pool: AdminAccount): Promise<void> {
  if (!operatorOnSubdomain(pool)) return;
  let id: string | null;
  try {
    id = await googleIdAs(pool.impersonationEmail, pool.impersonationEmail);
  } catch (e) {
    // googleIdAs throws when Google did not answer: a later run records it
    logger.warn({ err: e, adminAccountId: pool.id }, "could not read our operator's Google id; recorded on a later run");
    return;
  }
  if (!id || id === pool.operatorGoogleId) return;
  // our operator runs the pool, so nothing of ours waits to be removed
  await prisma.adminAccount.updateMany({
    where: { id: pool.id, impersonationEmail: pool.impersonationEmail },
    data: { operatorGoogleId: id, operatorRemovalPending: false },
  });
}

/** A failure that says the account acted through can't act any more (deleted, demoted, no API access). */
function isAccessProblem(error: string | undefined): boolean {
  return !!error && ACCESS_PROBLEMS.includes(classifyAccessError(new Error(error)).status);
}

/** The removal of our operator `operatorGoogleId` is done (or moot): clear it, unless a newer hand-over set it again. */
async function clearRemovalPending(adminAccountId: string, operatorGoogleId: string | null): Promise<void> {
  await prisma.adminAccount.updateMany({
    where: { id: adminAccountId, operatorRemovalPending: true, ...(operatorGoogleId ? { operatorGoogleId } : {}) },
    data: { operatorRemovalPending: false },
  });
}

async function noteRemoveFailed(adminAccountId: string, operator: string, why: string): Promise<void> {
  await recordPoolEventOnce(
    {
      adminAccountId,
      eventType: "operator_remove_failed",
      adminEmail: operator,
      detail: `Our admin ${operator} is still in the workspace and holds a seat: ${why}. The system tries again every few minutes; if this keeps failing, delete ${operator} in this workspace's Google Admin console.`.slice(0, 1000),
    },
    { after: LEFTOVER_EVENTS },
  );
}

/**
 * The client's admin a pool was handed to no longer works (deleted or demoted, e.g. by
 * a cancel that ran while this process had lost the pool lock), while our operator,
 * still waiting to be removed, still does: the pool runs through our operator again.
 * Nothing is deleted. True when switched back. Under the pool's lock.
 */
async function revertHandOver(pool: AdminAccount): Promise<boolean> {
  const operator = pool.placeholderEmail ? norm(pool.placeholderEmail) : null;
  if (!operator || !runsAsClientAdmin(pool) || !pool.operatorRemovalPending || !pool.operatorGoogleId) return false;
  const clientAdmin = norm(pool.impersonationEmail);
  const client = await probeAdminAccess(clientAdmin, pool.customerId);
  if (client.ok || !ACCESS_PROBLEMS.includes(client.status)) return false;
  if (!(await probeAdminAccess(operator, pool.customerId)).ok) return false;
  // Only that very account of ours (same Google id); a read Google did not answer
  // proves nothing, so nothing is switched back then.
  let operatorId: string | null;
  try {
    operatorId = await googleIdAs(operator, operator);
  } catch {
    return false;
  }
  if (operatorId !== pool.operatorGoogleId) return false;
  await assertPoolLockHeld(pool.id);
  const back = await prisma.adminAccount.updateMany({
    where: {
      id: pool.id,
      impersonationEmail: pool.impersonationEmail,
      operatorRemovalPending: true,
      operatorGoogleId: pool.operatorGoogleId,
    },
    data: { impersonationEmail: operator, placeholderEmail: operator, operatorRemovalPending: false },
  });
  if (back.count === 0) return false;
  forgetGoogleClient(clientAdmin);
  await recordPoolEvent({
    adminAccountId: pool.id,
    eventType: "handover_reverted",
    adminEmail: operator,
    detail: `The system can no longer act through the client's admin ${clientAdmin} (${client.message}), so it works through our admin ${operator} again, which had not been removed yet. Nothing was deleted. The pool is handed to a working admin of the client later.`.slice(0, 1000),
  });
  return true;
}

// ── cancel: the hand-back ────────────────────────────────────────────────────

/** The account a hand-back created for our operator, kept on its task between runs. */
export interface OperatorRecord {
  email: string;
  googleUserId: string;
}

export interface HandbackStepResult {
  status: "done" | "waiting" | "failed";
  message: string;
  /**
   * What the task keeps for its next run: the account it created for our operator
   * (operator), and an account it worked through because the client's admin no longer
   * worked (stone), deleted once our operator is back.
   */
  data?: { operator?: OperatorRecord; stone?: string };
}

export interface RestoreContext {
  /** the hand-back task running the step: only the pool's oldest open hand-back acts */
  taskId?: string;
  /** the domain the hand-back removes: a user of it may be deleted first to free a seat */
  clientDomain?: string | null;
  /** what earlier runs of the task kept (HandbackStepResult.data) */
  data?: unknown;
}

const LOST_ACCESS: Record<string, string> = {
  admin_missing: "Google no longer has this account",
  dwd_missing: "the workspace no longer grants our API access (DWD)",
  not_admin: "it is no longer a super admin",
  suspended: "it or the workspace is suspended",
};

function readKept(data: unknown): { operator: OperatorRecord | null; stone: string | null } {
  const d = (data ?? {}) as { operator?: { email?: unknown; googleUserId?: unknown }; stone?: unknown };
  const operator =
    typeof d.operator?.email === "string" && typeof d.operator?.googleUserId === "string"
      ? { email: norm(d.operator.email), googleUserId: d.operator.googleUserId }
      : null;
  return { operator, stone: typeof d.stone === "string" ? norm(d.stone) : null };
}

/** The oldest client_handback task of the pool that is still queued, running or waiting. */
async function oldestOpenHandback(adminAccountId: string): Promise<string | null> {
  const tasks = await prisma.migrationTask.findMany({
    where: { adminAccountId, status: { in: ["pending", "running", "waiting"] } },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    select: { id: true, steps: true },
  });
  return tasks.find((t) => taskKindOf(t.steps) === "client_handback")?.id ?? null;
}

/**
 * Bring our operator back on a recycled pool the client holds (see the file header).
 * "waiting" means Google is still setting the account up, or another job works on the
 * pool (retried, no attempt used). Of several hand-backs of one pool (a whole-order
 * cancel), only the oldest open one creates our operator; the others wait and then
 * find it in charge.
 */
export async function restoreOperator(adminAccountId: string, ctx: RestoreContext = {}): Promise<HandbackStepResult> {
  const kept = readKept(ctx.data);
  const keep =
    kept.operator || kept.stone
      ? { ...(kept.operator ? { operator: kept.operator } : {}), ...(kept.stone ? { stone: kept.stone } : {}) }
      : undefined;
  if (ctx.taskId) {
    const pool = await prisma.adminAccount.findUnique({ where: { id: adminAccountId } });
    if (pool && !operatorOnSubdomain(pool)) {
      const owner = await oldestOpenHandback(adminAccountId);
      if (owner && owner !== ctx.taskId) {
        return {
          status: "waiting",
          message: `Another cancel on this pool (task ${owner.slice(0, 8)}) is bringing our admin back; this one goes on once it has`,
          data: keep,
        };
      }
    }
  }
  const locked = await withPoolLock(adminAccountId, () => restoreOperatorLocked(adminAccountId, ctx));
  if (!locked.acquired) {
    return { status: "waiting", message: "Another job is changing who runs this pool right now; trying again shortly", data: keep };
  }
  return locked.value;
}

/**
 * The "bring_operator" step of a pool recycle (see the file header): a fresh admin of
 * ours on `sub`, created acting as the client's admin, made super admin, and switched to
 * once the system can act through it. "waiting" (no attempt used) while Google is still
 * setting the account up (DWD refuses a new account for a few minutes), while Google has
 * not released the seat of the user deleted to free one, or while another job works on
 * the pool.
 */
export async function bringOperatorForRecycle(
  adminAccountId: string,
  ctx: RestoreContext & { sub: string },
): Promise<HandbackStepResult> {
  const kept = readKept(ctx.data);
  const keep =
    kept.operator || kept.stone
      ? { ...(kept.operator ? { operator: kept.operator } : {}), ...(kept.stone ? { stone: kept.stone } : {}) }
      : undefined;
  const locked = await withPoolLock(adminAccountId, () => restoreOperatorLocked(adminAccountId, ctx, { sub: norm(ctx.sub) }));
  if (!locked.acquired) {
    return { status: "waiting", message: "Another job is changing who runs this pool right now; trying again shortly", data: keep };
  }
  return locked.value;
}

/** A pool recycle's step (bringOperatorForRecycle): our sub-domain, not on the pool row until the switch. */
interface RecycleMode {
  sub: string;
}

async function restoreOperatorLocked(adminAccountId: string, ctx: RestoreContext, recycle?: RecycleMode): Promise<HandbackStepResult> {
  const pool = await prisma.adminAccount.findUnique({ where: { id: adminAccountId } });
  if (!pool) return { status: "failed", message: "Pool not found" };
  const sub = recycle ? recycle.sub : recycledSubdomain(pool);
  if (!sub) {
    return { status: "failed", message: "This pool has no system sub-domain, so there is no admin of ours to bring back" };
  }
  if (recycle && isRecycledPool(pool) && recycledSubdomain(pool) !== sub) {
    return {
      status: "failed",
      message: `This pool already has another sub-domain of ours (${recycledSubdomain(pool)}), not ${sub}. Check the pool's history before pressing Retry.`,
    };
  }
  const kept = readKept(ctx.data);
  const rec = kept.operator && isOnDomain(kept.operator.email, sub) ? kept.operator : null;
  if (operatorOnSubdomain(pool)) {
    // a way-in account a run that stopped right after the switch did not delete yet
    const after = await finishWayIn(pool);
    return {
      status: "done",
      message: `Our admin ${pool.impersonationEmail} is already in charge${after ? `.${after}` : ""}`,
      data: rec ? { operator: rec } : undefined,
    };
  }

  const clientAdmin = norm(pool.impersonationEmail);
  // A recycle names our admin after the client's admin it replaces (admin@client.com ->
  // admin@<sub>); a hand-back brings our operator back at its own address.
  const preferred = recycle
    ? `${clientAdmin.split("@")[0] || "admin"}@${sub}`
    : pool.placeholderEmail && isOnDomain(pool.placeholderEmail, sub)
      ? norm(pool.placeholderEmail)
      : `admin@${sub}`;
  const purpose = recycle ? "create our admin" : "bring our admin back";

  // 1. The account an earlier run of this hand-back created, once the system can act
  //    through it (and it is still that very account).
  if (rec && (await probeAdminAccess(rec.email, pool.customerId)).ok) {
    let recId: string | null;
    try {
      recId = await googleIdAs(rec.email, rec.email);
    } catch (e) {
      return { status: "waiting", message: errMessage(e), data: { operator: rec, ...(kept.stone ? { stone: kept.stone } : {}) } };
    }
    if (recId === rec.googleUserId) return switchToOperator(pool, rec, kept.stone, "", null, recycle);
  }

  // 2. Who the system acts through meanwhile: the client's admin; when Google says it can
  //    no longer act through it (an access problem, not a failed call), another admin of
  //    the client on record that works; else a super admin staff made by hand after the
  //    system asked for one (a way-in, used only to create a fresh account).
  const client = await probeAdminAccess(clientAdmin, pool.customerId);
  let actor = clientAdmin;
  let stone = kept.stone;
  let via = "";
  if (!client.ok) {
    if (!ACCESS_PROBLEMS.includes(client.status)) {
      // a call that failed says nothing about the client's admin: no way-in is looked for
      return lostAccess(pool, clientAdmin, client, preferred, rec, kept.stone, sub, purpose);
    }
    const other = await workingRecordedClientAdmin(pool, clientAdmin);
    if (other) {
      // (a way-in an earlier run used, if any, stays recorded: it is deleted after the switch)
      actor = other;
      via = `The client's admin ${clientAdmin} no longer works (${LOST_ACCESS[client.status] ?? client.status}), so the system works through the client's other admin ${other}. `;
    } else {
      const found = await findStone(pool, [rec?.email, stone, ...wayInAddresses(preferred, sub)], rec);
      if (!found) return lostAccess(pool, clientAdmin, client, preferred, rec, kept.stone, sub, purpose);
      actor = found;
      stone = found;
    }
  }

  // 3. Our operator's fresh account: the one this hand-back created, else a new one.
  let existing: OperatorRecord | null = null;
  if (rec) {
    try {
      const account = await getUserOrNull(actor, rec.email);
      if (account?.id === rec.googleUserId) existing = rec;
    } catch (e) {
      return { status: "failed", message: `Could not look up ${rec.email}: ${errMessage(e)}`, data: { operator: rec } };
    }
  }
  let note = via;
  let fresh: OperatorRecord;
  if (existing) {
    fresh = existing;
  } else {
    const made = await createFreshOperator(pool, actor, stone, preferred, sub, ctx.clientDomain ?? null, !!recycle);
    // "waiting": Google has not released the seat this hand-back freed yet (no attempt used)
    if (!made.ok) return { status: made.status, message: `${via}${made.message}`.slice(0, 1000), data: stone ? { stone } : undefined };
    fresh = made.account;
    note = via + made.note;
  }
  const data = { operator: fresh, ...(stone ? { stone } : {}) };
  const freshEmail = fresh.email;

  // 4. Super-admin (idempotent).
  await assertPoolLockHeld(pool.id);
  try {
    await callGoogleApi(actor, ({ directory }) =>
      directory.users.makeAdmin({ userKey: freshEmail, requestBody: { status: true } }),
    );
  } catch (e) {
    if (googleStatus(e) === 404) {
      return { status: "waiting", message: `${note}Google has not finished creating ${fresh.email} yet; trying again shortly`, data };
    }
    return { status: "failed", message: `${note}Could not make ${fresh.email} a super admin: ${errMessage(e)}`, data };
  }

  // 5. Wait until the system can act through it.
  const ready = await probeAdminAccess(fresh.email, pool.customerId);
  if (!ready.ok) {
    return {
      status: "waiting",
      message: `${note}Our admin ${fresh.email} is created and made super admin; waiting until Google lets the system act through it (${ready.message})`,
      data,
    };
  }
  let freshId: string | null;
  try {
    freshId = await googleIdAs(fresh.email, fresh.email);
  } catch (e) {
    return { status: "waiting", message: `${note}Our admin ${fresh.email} is ready, but ${errMessage(e)}`, data };
  }
  if (freshId !== fresh.googleUserId) {
    return { status: "waiting", message: `The account at ${fresh.email} changed while it was being set up; starting again`, data: stone ? { stone } : undefined };
  }

  // 6. Switch.
  return switchToOperator(pool, fresh, stone, note, actor, recycle);
}

/**
 * Another admin of the client on record (the designated admin of a domain of this pool
 * that is not removed, active in our records) the system can act through, staying
 * domains' admins first; null when none works. Up to 3 are tried.
 */
async function workingRecordedClientAdmin(pool: AdminAccount, except: string): Promise<string | null> {
  const rows = await prisma.orderUser.findMany({
    where: {
      adminAccountId: pool.id,
      isWorkspaceAdmin: true,
      status: "active",
      orderDomain: { status: { not: "cancelled" }, removedAt: null },
    },
    select: { email: true, orderDomain: { select: { status: true } } },
    orderBy: { createdAt: "asc" },
  });
  const ordered = [
    ...rows.filter((r) => r.orderDomain.status !== "cancelling"),
    ...rows.filter((r) => r.orderDomain.status === "cancelling"),
  ];
  const ours = new Set([norm(except), ...(pool.placeholderEmail ? [norm(pool.placeholderEmail)] : [])]);
  const tried = new Set<string>();
  for (const r of ordered) {
    const email = norm(r.email);
    if (ours.has(email) || tried.has(email)) continue;
    if (tried.size >= 3) break;
    tried.add(email);
    if ((await probeAdminAccess(email, pool.customerId)).ok) return email;
  }
  return null;
}

/** The addresses on the sub-domain where staff may make a way-in account: our operator's, else admin@<sub>. */
function wayInAddresses(preferred: string, sub: string): string[] {
  return [...new Set([preferred, `admin@${sub}`])];
}

/** Clock difference allowed between Google (an account's creationTime) and this server (the journal). */
const CLOCK_SKEW_MS = 2 * 60_000;

/**
 * A super admin at one of `addresses` the system can act through that this hand-back
 * did not create, and that staff provably made by hand: Google created it after this
 * hand-back asked for one (its first operator_restore_failed since the client's hand-over).
 * An account made before that (the client's own, say) is never used. The way back in
 * when no admin of the client works. When none is found but Google did not answer for
 * one of them, this throws (the run is tried again) instead of reporting that there is
 * no way back in.
 */
async function findStone(
  pool: AdminAccount,
  addresses: Array<string | null | undefined>,
  rec: OperatorRecord | null,
): Promise<string | null> {
  const tenure = await prisma.adminPoolEvent.findFirst({
    where: { adminAccountId: pool.id, eventType: "operator_handed_over" },
    orderBy: { createdAt: "desc" },
    select: { createdAt: true },
  });
  const asked = await prisma.adminPoolEvent.findFirst({
    where: {
      adminAccountId: pool.id,
      eventType: "operator_restore_failed",
      ...(tenure ? { createdAt: { gt: tenure.createdAt } } : {}),
    },
    orderBy: { createdAt: "asc" },
    select: { createdAt: true },
  });
  // nothing asked staff for a way in yet: no account can be one
  if (!asked) return null;
  const unanswered: string[] = [];
  for (const address of [...new Set(addresses.filter((a): a is string => !!a).map(norm))]) {
    if (!(await probeAdminAccess(address, pool.customerId)).ok) continue;
    let account: admin_directory_v1.Schema$User | null;
    try {
      account = await getUserOrNull(address, address);
    } catch (e) {
      unanswered.push(`${address} could not be read (${errMessage(e)})`);
      continue;
    }
    if (!account?.id || account.id === rec?.googleUserId) continue;
    const made = account.creationTime ? Date.parse(account.creationTime) : NaN;
    if (!Number.isFinite(made) || made < asked.createdAt.getTime() - CLOCK_SKEW_MS) {
      logger.warn({ adminAccountId: pool.id, address }, "an account at a way-in address predates the request for one; not used");
      continue;
    }
    await recordPoolEventOnce({
      adminAccountId: pool.id,
      eventType: "way_in_used",
      adminEmail: address,
      detail: `No admin of the client works, so the system works through ${address}, made by hand after it asked for a way in, to bring our admin back; it is deleted once our admin is in charge (only made a regular user while the client keeps other domains here).`,
    });
    return address;
  }
  if (unanswered.length > 0) {
    throw new Error(`The client's admin no longer works, and ${unanswered.join("; ")}`.slice(0, 1000));
  }
  return null;
}

async function lostAccess(
  pool: AdminAccount,
  clientAdmin: string,
  client: AccessProbe,
  preferred: string,
  rec: OperatorRecord | null,
  stone: string | null = null,
  sub: string | null = recycledSubdomain(pool),
  purpose = "bring our admin back",
): Promise<HandbackStepResult> {
  const data = rec || stone ? { ...(rec ? { operator: rec } : {}), ...(stone ? { stone } : {}) } : undefined;
  if (!ACCESS_PROBLEMS.includes(client.status)) {
    return {
      status: "failed",
      message: `Google could not be reached through the client's admin ${clientAdmin} (${client.message}). Nothing was changed; the system tries again. If this keeps failing, check this workspace in the Google Admin console, then press Retry on this task.`.slice(0, 1000),
      data,
    };
  }
  const alt = sub && norm(preferred) !== `admin@${sub}` ? ` (if an account is already there, use admin@${sub} instead)` : "";
  const fix =
    client.status === "dwd_missing"
      ? "Fix it by hand: in this workspace's Google Admin console (Security > Access and data control > API controls > Domain-wide delegation) add our service account's client ID with its scopes again, then press Retry on this task."
      : `Fix it by hand: give the client's admin its super admin role back, or create ${preferred} as a new super admin in this workspace's Google Admin console${alt}; the system uses it once to create a fresh admin of its own, then deletes it. Only an account made after this message counts. Then press Retry on this task.`;
  const message =
    `The system can no longer act through the client's admin ${clientAdmin} ` +
    `(${LOST_ACCESS[client.status] ?? client.status}: ${client.message}), so it can't ${purpose}. ${fix}`;
  await recordPoolEventOnce({
    adminAccountId: pool.id,
    eventType: "operator_restore_failed",
    adminEmail: clientAdmin,
    detail: message.slice(0, 1000),
  });
  return { status: "failed", message, data };
}

/** Google refused the address itself (taken, or held for a while after a delete). */
function addressTaken(e: unknown): boolean {
  return googleStatus(e) === 409 || /already exists|duplicate/i.test(errMessage(e));
}

/** Google has no license left for a new account (automatic licensing, every seat used). */
function noFreeSeat(e: unknown): boolean {
  const msg = errMessage(e);
  return /licen[cs]e|seat|user limit/i.test(msg) && !/already/i.test(msg);
}

// ── hand-back marks ──────────────────────────────────────────────────────────
//
// Before each Google change the hand-back must be able to recognise or finish after a
// crash, a lost answer or a retry, it journals a mark, and it reads back only the marks
// of the current hand-back: those newer than the pool's newest hand-over or restore.
// Being journal entries, they hold for every task of the pool, staff Retry included.
//   operator_creating  before our operator is inserted at an address; the entry's id is
//                      stamped on the account (externalIds), so a later run recognises
//                      the account as this hand-back's own and uses it
//   seat_freeing       before a user is deleted to free a seat for our operator
//   seat_freed         that user is gone: no other user is deleted for this hand-back

const OPERATOR_CREATING = "operator_creating";
const SEAT_FREEING = "seat_freeing";
const SEAT_FREED = "seat_freed";
/**
 * A client's tenure starts with a hand-over; its hand-back ends with a restore, and a
 * pool recycle ends a client's own workspace with our admin created (operator_created).
 */
const TENURE_BOUNDARIES = ["operator_handed_over", "operator_restored", "operator_created"];
/** externalIds customType of the mark on an account a hand-back created. */
const HANDBACK_MARK = "alms-handback";
/** How long a hand-back waits for Google to release the seat of the user it deleted. */
const SEAT_RELEASE_WAIT_MS = 24 * 3600_000;
/** Users tried per run when Google refuses to delete one (a legal hold, say). */
const MAX_SEAT_TRIES = 5;

interface Mark {
  id: string;
  email: string;
  domain: string | null;
  at: Date;
}

interface HandbackMarks {
  creating: Mark[];
  freeing: Mark[];
  freed: Mark[];
}

/** The current hand-back's marks, oldest first. */
async function readHandbackMarks(adminAccountId: string): Promise<HandbackMarks> {
  const start = await prisma.adminPoolEvent.findFirst({
    where: { adminAccountId, eventType: { in: TENURE_BOUNDARIES } },
    orderBy: { createdAt: "desc" },
    select: { createdAt: true },
  });
  const rows = await prisma.adminPoolEvent.findMany({
    where: {
      adminAccountId,
      eventType: { in: [OPERATOR_CREATING, SEAT_FREEING, SEAT_FREED] },
      ...(start ? { createdAt: { gt: start.createdAt } } : {}),
    },
    orderBy: { createdAt: "desc" },
    take: 100,
    select: { id: true, eventType: true, adminEmail: true, clientLabel: true, createdAt: true },
  });
  const marks: HandbackMarks = { creating: [], freeing: [], freed: [] };
  for (const r of rows.reverse()) {
    if (!r.adminEmail) continue;
    const m: Mark = { id: r.id, email: norm(r.adminEmail), domain: r.clientLabel, at: r.createdAt };
    if (r.eventType === OPERATOR_CREATING) marks.creating.push(m);
    else if (r.eventType === SEAT_FREEING) marks.freeing.push(m);
    else marks.freed.push(m);
  }
  return marks;
}

/** Journal a mark and wait until it is stored: the Google change it announces comes only after. */
async function writeMark(
  adminAccountId: string,
  eventType: string,
  email: string,
  domain: string | null,
  detail: string,
): Promise<Mark> {
  const ev = await prisma.adminPoolEvent.create({
    data: { adminAccountId, eventType, adminEmail: email, clientLabel: domain, detail: detail.slice(0, 1000) },
  });
  return { id: ev.id, email, domain, at: ev.createdAt };
}

/** True when the account at `email` carries the mark of one of this hand-back's creates of that address. */
function carriesOwnMark(account: admin_directory_v1.Schema$User, email: string, creating: Mark[]): boolean {
  if (norm(account.primaryEmail ?? "") !== email) return false;
  const ids = new Set(creating.filter((m) => m.email === email).map((m) => m.id));
  const ext: unknown[] = Array.isArray(account.externalIds) ? account.externalIds : [];
  return ext.some((x) => {
    const v = x as { customType?: unknown; value?: unknown } | null;
    return v?.customType === HANDBACK_MARK && typeof v.value === "string" && ids.has(v.value);
  });
}

const when = (d: Date) => `${d.toISOString().slice(0, 16).replace("T", " ")} UTC`;

// ── our operator's fresh account ─────────────────────────────────────────────

/** What createFreshOperator gives the hand-back step; "waiting" uses no attempt. */
type FreshOperatorResult =
  | { ok: true; account: OperatorRecord; note: string }
  | { ok: false; status: "waiting" | "failed"; message: string };

/**
 * Our operator's fresh account, created acting as `actor`.
 *
 * - An account an earlier, interrupted try of this hand-back created (its answer or its
 *   record was lost) is recognised by the mark stamped on it and used, never left behind.
 * - Otherwise a new account at `preferred`, else at another address on the sub-domain
 *   when Google holds that one or someone else's account is there. An account found at
 *   an address is deleted first only when it is provably our own earlier admin (its
 *   Google id is the pool's operatorGoogleId); any other account is left alone (it may be
 *   a staying client's mailbox; the sub-domain purge removes it once the pool is empty).
 * - When Google has no free seat, ONE user without admin rights of a domain being
 *   cancelled is deleted first, once per hand-back (freeSeatForOperator); while Google
 *   has not released that user's seat yet, this waits instead of deleting another.
 *
 * The account's Google id is saved as operatorGoogleId, with its address and password,
 * as soon as Google has it.
 */
async function createFreshOperator(
  pool: AdminAccount,
  actor: string,
  stone: string | null,
  preferred: string,
  sub: string,
  clientDomain: string | null,
  recycle = false,
): Promise<FreshOperatorResult> {
  const failed = (message: string): FreshOperatorResult => ({
    ok: false,
    status: "failed",
    message: message.slice(0, 1000),
  });
  let marks: HandbackMarks;
  try {
    marks = await readHandbackMarks(pool.id);
  } catch (e) {
    return failed(`Could not read this pool's history before bringing our admin back (${errMessage(e)}); trying again`);
  }

  // A user an earlier try deleted to free a seat, whose record that try never finished (it
  // stopped, or Google's answer was lost): finish it now (order user deleted, seat_freed),
  // even if Google has released the seat by itself meanwhile, so the cancel's journal says
  // that user went before our admin was back. Best effort: the cancel's user removal
  // settles that record anyway.
  if (marks.freeing.length > 0 && marks.freed.length === 0) {
    try {
      await seatFreedEarlier(pool, actor, marks);
    } catch (e) {
      logger.warn({ err: e, adminAccountId: pool.id }, "could not finish an earlier seat-freeing deletion's record");
    }
  }

  // 1. An account an earlier try of this hand-back created.
  const own = await adoptOwnOperator(pool, actor, marks, recycle);
  if (own.kind === "error") return failed(own.message);
  if (own.kind === "found") return { ok: true, account: own.account, note: own.note + freedNote(marks) };

  // 2. A new account.
  const tried: string[] = [];
  const leftAlone: string[] = [];
  let freedNow: Mark | null = null;
  const earlier = marks.creating.map((m) => m.email).filter((e) => isOnDomain(e, sub));
  for (const email of [...new Set([preferred, ...earlier, ...alternateAddresses(preferred, sub)])]) {
    if (email === stone || email === norm(actor) || isRunAsEmail(pool, email)) {
      tried.push(`${email}: the account the system works through for now`);
      continue;
    }
    let existing: admin_directory_v1.Schema$User | null;
    try {
      existing = await getUserOrNull(actor, email);
    } catch (e) {
      return failed(`Could not look up ${email}: ${errMessage(e)}`);
    }
    if (existing) {
      const ours =
        !!existing.id && !!pool.operatorGoogleId && existing.id === pool.operatorGoogleId && norm(existing.primaryEmail ?? "") === email;
      if (!ours) {
        // the client's account (or an alias of one): never touched before our admin is back
        leftAlone.push(email);
        tried.push(`${email}: an account the system did not create is there, so it is left alone`);
        continue;
      }
      // our own earlier admin, still in the workspace: deleted by its Google id, then a fresh one made
      await assertPoolLockHeld(pool.id);
      const gone = await deleteAccount(actor, existing.id!);
      if (!gone.ok) {
        tried.push(`${email}: our earlier admin is still there and could not be deleted (${gone.error})`);
        continue;
      }
      forgetGoogleClient(email);
      if (!gone.missing) {
        await recordPoolEvent({
          adminAccountId: pool.id,
          eventType: "operator_replaced",
          adminEmail: email,
          detail: `Our earlier admin ${email}, still in the workspace, was deleted (acting as ${actor}); a fresh account is created for our admin.`,
        });
      }
    }
    for (let attempt = 0; attempt < 2; attempt++) {
      const made = await insertOperator(pool, actor, email, marks, leftAlone, recycle);
      if (made.kind === "created") {
        const moved =
          leftAlone.length > 0
            ? `${leftAlone.join(", ")} ${leftAlone.length > 1 ? "hold accounts" : "holds an account"} the system did not create, left alone; our admin is created at ${email} instead. `
            : "";
        return { ok: true, account: made.account, note: freedNote(marks) + moved };
      }
      if (made.kind === "failed") return failed(`${freedNote(marks)}${made.message}`);
      if (made.kind === "taken") {
        tried.push(`${email}: ${made.message}`);
        break;
      }
      // Google has no free seat for it
      if (freedNow) return seatWait(stillReleasing(freedNow, made.message));
      const seat = await freeSeat(pool, actor, stone, clientDomain, marks, made.message);
      if (seat.kind === "freed") {
        freedNow = seat.mark;
        continue;
      }
      return seatWait(seat);
    }
  }
  return failed(`Google refused every address tried for our admin: ${tried.join("; ")}`);
}

/**
 * An account an earlier try of this hand-back created whose answer or record was lost (a
 * crash, a lost answer, a step result never saved): the newest account at one of this
 * hand-back's create marks that carries the mark. Any other such account is deleted at
 * the switch (removeOwnExtras).
 */
async function adoptOwnOperator(
  pool: AdminAccount,
  actor: string,
  marks: HandbackMarks,
  recycle = false,
): Promise<{ kind: "none" } | { kind: "found"; account: OperatorRecord; note: string } | { kind: "error"; message: string }> {
  for (const email of [...new Set(marks.creating.map((m) => m.email))].reverse()) {
    let account: admin_directory_v1.Schema$User | null;
    try {
      account = await getUserOrNull(actor, email);
    } catch (e) {
      return { kind: "error", message: `Could not look up ${email}: ${errMessage(e)}` };
    }
    if (!account?.id || !carriesOwnMark(account, email, marks.creating)) continue;
    // its password was saved in the same write as its id; otherwise it is not known (the switch sets one).
    // A recycle keeps the pool's password (the client's admin's, which the browser signs
    // in with) until the switch.
    const passwordSaved = pool.operatorGoogleId === account.id && norm(pool.placeholderEmail ?? "") === email;
    try {
      await prisma.adminAccount.update({
        where: { id: pool.id },
        data: {
          placeholderEmail: email,
          operatorGoogleId: account.id,
          operatorRemovalPending: false,
          ...(passwordSaved || recycle ? {} : { password: null }),
        },
      });
    } catch (e) {
      return { kind: "error", message: `Could not save our admin ${email} (${errMessage(e)}); trying again` };
    }
    return {
      kind: "found",
      account: { email, googleUserId: account.id },
      note: `${email}, created by an earlier try of this cancel, is used. `,
    };
  }
  return { kind: "none" };
}

type InsertOutcome =
  | { kind: "created"; account: OperatorRecord }
  | { kind: "taken"; message: string }
  | { kind: "no_seat"; message: string }
  | { kind: "failed"; message: string };

/**
 * One insert of our operator at `email`, acting as `actor`. Its mark is journaled first
 * (one per address and hand-back) and stamped on the account. The insert is never sent
 * twice blindly: after an answer that may hide a create Google carried out (a conflict,
 * a 5xx, no answer at all) the address is looked up, and an account there that carries
 * the mark is this hand-back's own.
 */
async function insertOperator(
  pool: AdminAccount,
  actor: string,
  email: string,
  marks: HandbackMarks,
  leftAlone: string[] = [],
  recycle = false,
): Promise<InsertOutcome> {
  let mark = marks.creating.find((m) => m.email === email);
  if (!mark) {
    const why = leftAlone.length > 0 ? ` (${leftAlone.join(", ")}: an account the system did not create, left alone)` : "";
    try {
      mark = await writeMark(
        pool.id,
        OPERATOR_CREATING,
        email,
        null,
        recycle
          ? `Creating our admin ${email} (acting as ${actor}) to take over the client's workspace for the recycle${why}.`
          : `Creating our admin ${email} (acting as ${actor}) to bring it back for the cancel${why}.`,
      );
    } catch (e) {
      return {
        kind: "failed",
        message: `Could not record that our admin ${email} is being created (${errMessage(e)}); nothing was created, trying again`,
      };
    }
    marks.creating.push(mark);
  }
  const markId = mark.id;
  const password = generateTemporaryPassword();
  let account: admin_directory_v1.Schema$User;
  let knownPassword: string | null = password;
  await assertPoolLockHeld(pool.id);
  try {
    const res = await callGoogleApi(
      actor,
      ({ directory }) =>
        directory.users.insert({
          requestBody: {
            primaryEmail: email,
            name: operatorName(email),
            password,
            changePasswordAtNextLogin: false,
            externalIds: [{ type: "custom", customType: HANDBACK_MARK, value: markId }],
          },
        }),
      { maxRetries: 0 },
    );
    account = res.data;
  } catch (e) {
    const msg = errMessage(e);
    if (noFreeSeat(e)) return { kind: "no_seat", message: msg };
    const status = googleStatus(e);
    const unsure = addressTaken(e) || status === undefined || status === 429 || status >= 500;
    if (!unsure) {
      return ACCESS_PROBLEMS.includes(classifyAccessError(e).status)
        ? { kind: "failed", message: `${actor} could not create ${email}: ${msg}` }
        : { kind: "failed", message: `Google could not create ${email}: ${msg}` };
    }
    let found: admin_directory_v1.Schema$User | null;
    try {
      found = await getUserOrNull(actor, email);
    } catch (e2) {
      return {
        kind: "failed",
        message: `Google did not confirm whether it created ${email} (${msg}; then ${errMessage(e2)}); the system checks again on the next try`,
      };
    }
    if (found && carriesOwnMark(found, email, marks.creating)) {
      account = found;
      knownPassword = null; // which try of this hand-back created it is not known
    } else if (found) {
      return { kind: "taken", message: `${msg}; an account the system did not create is there` };
    } else if (addressTaken(e)) {
      return { kind: "taken", message: msg };
    } else {
      return {
        kind: "failed",
        message: `Google did not confirm whether it created ${email} (${msg}); the system checks again on the next try`,
      };
    }
  }
  const googleUserId = account.id;
  if (!googleUserId) {
    return { kind: "failed", message: `Google created ${email} but did not return its id; the system picks it up on the next try` };
  }
  // Saved once Google has it, so the stored password always belongs to this account. A
  // recycle keeps the pool's password (the client's admin's) until the switch, which
  // gives our admin a new one anyway.
  try {
    await prisma.adminAccount.update({
      where: { id: pool.id },
      data: {
        placeholderEmail: email,
        ...(recycle ? {} : { password: knownPassword }),
        operatorGoogleId: googleUserId,
        operatorRemovalPending: false,
      },
    });
  } catch (e) {
    return {
      kind: "failed",
      message: `Our admin ${email} was created in Google, but the system could not save it (${errMessage(e)}); it picks it up again on the next try`,
    };
  }
  return { kind: "created", account: { email, googleUserId } };
}

// ── a seat for our operator on a full workspace ─────────────────────────────

type SeatOutcome = { kind: "wait" | "fail"; message: string };

const seatWait = (s: SeatOutcome): FreshOperatorResult => ({
  ok: false,
  status: s.kind === "wait" ? "waiting" : "failed",
  message: s.message.slice(0, 1000),
});

/** "ava@… was deleted first, to free a seat for our admin. " once this hand-back freed one. */
function freedNote(marks: HandbackMarks): string {
  const f = marks.freed[0];
  return f ? `${f.email} was deleted first, to free a seat for our admin. ` : "";
}

/**
 * Google still has no seat for our operator although this hand-back deleted `freed` to
 * free one: wait (Google can take up to a day to release a deleted user's license), and
 * after that long fail with what staff can do. Nothing else is deleted either way.
 */
function stillReleasing(freed: Mark, insertMessage: string): SeatOutcome {
  if (Date.now() - freed.at.getTime() < SEAT_RELEASE_WAIT_MS) {
    return {
      kind: "wait",
      message: `Google has no free seat for our admin yet (${insertMessage}): ${freed.email} was deleted at ${when(freed.at)} to free one, and Google has not released its license yet (Google says this can take up to 24 hours). Nothing else is deleted before our admin is back; the system tries again every few minutes. To go on sooner, free or add a seat in this workspace's Admin console.`,
    };
  }
  return {
    kind: "fail",
    message: `Google still has no free seat for our admin (${insertMessage}), although ${freed.email} was deleted at ${when(freed.at)} to free one, so the client may have used that seat. Nothing else is deleted before our admin is back: free or add a seat in this workspace's Admin console, then press Retry on this task.`,
  };
}

/**
 * No free seat for our operator. A hand-back deletes at most ONE user to free one: when
 * it already did (on an earlier run, by another task of the pool, or just before a
 * crash) it waits for Google instead; otherwise freeSeatForOperator picks one.
 */
async function freeSeat(
  pool: AdminAccount,
  actor: string,
  stone: string | null,
  clientDomain: string | null,
  marks: HandbackMarks,
  insertMessage: string,
): Promise<{ kind: "freed"; mark: Mark } | SeatOutcome> {
  const earlier = await seatFreedEarlier(pool, actor, marks);
  if (earlier.kind === "error") return { kind: "fail", message: earlier.message };
  if (earlier.kind === "freed") return stillReleasing(earlier.mark, insertMessage);
  const r = await freeSeatForOperator(pool, actor, stone, clientDomain, marks);
  if (r.freed) return { kind: "freed", mark: r.freed };
  return {
    kind: "fail",
    message: `Google has no free seat for our admin (${insertMessage}), and no user of the cancelled domain could be deleted first to free one: ${r.why}. Free or add a seat in this workspace, then press Retry on this task.`,
  };
}

/**
 * The user this hand-back already deleted to free a seat, if any: a seat_freed mark, or a
 * seat_freeing mark whose user is gone (the run that deleted it stopped before recording
 * it; its record is finished now).
 */
async function seatFreedEarlier(
  pool: AdminAccount,
  actor: string,
  marks: HandbackMarks,
): Promise<{ kind: "none" } | { kind: "freed"; mark: Mark } | { kind: "error"; message: string }> {
  const done = marks.freed[0];
  if (done) return { kind: "freed", mark: done };
  for (const m of marks.freeing) {
    let account: admin_directory_v1.Schema$User | null;
    try {
      account = await getUserOrNull(actor, m.email);
    } catch (e) {
      return {
        kind: "error",
        message: `Could not check whether ${m.email}, picked earlier to free a seat for our admin, is still there (${errMessage(e)}); trying again`,
      };
    }
    if (account) continue; // not deleted: Google refused it, or the run stopped before the delete
    const freed = await settleFreedUser(
      pool,
      m.email,
      m.domain,
      m.at,
      `${m.email}, picked to free a seat for our admin (a user of the cancelled ${m.domain ?? "domain"}), is no longer in the workspace.`,
    );
    marks.freed.push(freed);
    return { kind: "freed", mark: freed };
  }
  return { kind: "none" };
}

/**
 * A delete Google clearly refused (a 4xx such as a legal hold), as opposed to an error
 * that may pass (a timeout, a 5xx, a rate limit) and after which the same user is tried again.
 */
function isClearRefusal(status: number | undefined, error: string | undefined): boolean {
  if (status === undefined || status < 400 || status >= 500 || status === 408 || status === 429) return false;
  return !/rate limit|quota|backend error|try again/i.test(error ?? "");
}

/**
 * The workspace is full: delete ONE user of a domain being cancelled (the hand-back's own
 * domain first), acting as `actor`, so our operator gets its seat. Only a user without
 * admin rights is ever picked; never the account the system works through, the actor or
 * a way-in account. A user an earlier run of this hand-back picked goes first, so a
 * resumed run deletes that same user. Each pick is journaled (seat_freeing) before Google
 * deletes it; when Google refuses one, the next is tried, up to MAX_SEAT_TRIES. Returns
 * the deletion (its order user records marked deleted), or why there was none.
 */
async function freeSeatForOperator(
  pool: AdminAccount,
  actor: string,
  stone: string | null,
  clientDomain: string | null,
  marks: HandbackMarks,
): Promise<{ freed: Mark; why?: undefined } | { freed: null; why: string }> {
  const cancelling = await prisma.orderDomain.findMany({
    where: { adminAccountId: pool.id, status: "cancelling", removedAt: null },
    select: { domain: true },
    orderBy: { createdAt: "asc" },
  });
  const domains = [...new Set([clientDomain, ...cancelling.map((d) => d.domain)].filter((d): d is string => !!d).map(norm))];
  const keep = new Set([norm(pool.impersonationEmail), norm(actor), ...(stone ? [stone] : [])]);
  const plain: Array<{ email: string; domain: string }> = [];
  const admins: string[] = [];
  const problems: string[] = [];
  let keptThere = false;
  for (const domain of domains) {
    let users: Array<{ email: string; isAdmin: boolean }>;
    try {
      users = await listDomainUsers(actor, domain);
    } catch (e) {
      logger.warn({ err: e, domain }, "could not list a cancelled domain's users to free a seat");
      problems.push(`the users of ${domain} could not be listed (${errMessage(e)})`);
      continue;
    }
    for (const u of users) {
      if (keep.has(u.email)) {
        keptThere = true;
        continue;
      }
      if (u.isAdmin) admins.push(u.email);
      else plain.push({ email: u.email, domain });
    }
  }
  const picked = new Set(marks.freeing.map((m) => m.email));
  plain.sort((a, b) => Number(picked.has(b.email)) - Number(picked.has(a.email)));
  const refused: string[] = [];
  for (const c of plain.slice(0, MAX_SEAT_TRIES)) {
    if (!picked.has(c.email)) {
      try {
        marks.freeing.push(
          await writeMark(
            pool.id,
            SEAT_FREEING,
            c.email,
            c.domain,
            `Google has no free seat for our admin, so ${c.email}, a user of the cancelled ${c.domain}, is deleted first (acting as ${actor}).`,
          ),
        );
      } catch (e) {
        problems.push(`the system could not record that it deletes ${c.email} first (${errMessage(e)})`);
        break;
      }
      picked.add(c.email);
    }
    await assertPoolLockHeld(pool.id);
    const gone = await deleteAccount(actor, c.email, { demote: false });
    if (!gone.ok) {
      // Google may have deleted the user although its answer was an error (a timeout, a
      // 5xx). Look it up before anything else: a second user is never deleted before our
      // admin is back (I3).
      let still: admin_directory_v1.Schema$User | null;
      try {
        still = await getUserOrNull(actor, c.email);
      } catch (e) {
        problems.push(
          `Google did not confirm whether it deleted ${c.email} (${gone.error}; then ${errMessage(e)}); the system checks again on the next try`,
        );
        break;
      }
      if (!still) {
        forgetGoogleClient(c.email);
        const freed = await settleFreedUser(
          pool,
          c.email,
          c.domain,
          new Date(),
          `Google had no free seat for our admin, so ${c.email}, a user of the cancelled ${c.domain}, was deleted first (acting as ${actor}).`,
        );
        marks.freed.push(freed);
        return { freed };
      }
      // Still there. Only a clear refusal (a legal hold, say) moves on to the next user;
      // any other error is tried again on the next run, with this same user first.
      if (!isClearRefusal(gone.status, gone.error)) {
        problems.push(`Google did not delete ${c.email} (${gone.error}); the system tries again on the next try`);
        break;
      }
      logger.warn({ email: c.email, error: gone.error }, "could not delete a user to free a seat for our admin");
      refused.push(`${c.email} (${gone.error})`);
      continue;
    }
    forgetGoogleClient(c.email);
    const freed = await settleFreedUser(
      pool,
      c.email,
      c.domain,
      new Date(),
      `Google had no free seat for our admin, so ${c.email}, a user of the cancelled ${c.domain}, was deleted first (acting as ${actor}).`,
    );
    marks.freed.push(freed);
    return { freed };
  }
  const why: string[] = [];
  if (refused.length > 0) why.push(`Google refused to delete ${refused.join("; ")}`);
  why.push(...problems);
  if (plain.length === 0 && problems.length === 0) {
    why.push(
      admins.length > 0
        ? `every other user left there is an admin (${admins.join(", ")}), and no admin is deleted before our admin is back`
        : keptThere
          ? "only the client's admin the system works through is left there"
          : "no user is left there",
    );
  }
  return { freed: null, why: why.join("; ") };
}

/** The users of `domain`, read acting as `actAs` (a delegated admin counts as an admin). */
async function listDomainUsers(actAs: string, domain: string): Promise<Array<{ email: string; isAdmin: boolean }>> {
  const out: Array<{ email: string; isAdmin: boolean }> = [];
  let pageToken: string | undefined;
  let pages = 0;
  do {
    const res = await callGoogleApi(actAs, ({ directory }) =>
      directory.users.list({
        domain,
        maxResults: 500,
        pageToken,
        fields: "users(primaryEmail,isAdmin,isDelegatedAdmin),nextPageToken",
      }),
    );
    for (const u of res.data.users ?? []) {
      if (u.primaryEmail) out.push({ email: norm(u.primaryEmail), isAdmin: u.isAdmin === true || u.isDelegatedAdmin === true });
    }
    pageToken = res.data.nextPageToken ?? undefined;
    pages += 1;
  } while (pageToken && pages < 10);
  return out;
}

/** A user deleted to free a seat: its order user records are marked deleted (audited), and seat_freed is journaled. */
async function settleFreedUser(
  pool: AdminAccount,
  email: string,
  domain: string | null,
  at: Date,
  detail: string,
): Promise<Mark> {
  const rows = await prisma.orderUser.findMany({
    where: { adminAccountId: pool.id, email: { equals: email, mode: "insensitive" }, status: { not: "deleted" } },
    select: { id: true, orderId: true },
  });
  if (rows.length > 0) {
    await prisma.orderUser.updateMany({
      where: { id: { in: rows.map((r) => r.id) } },
      data: { status: "deleted", deletedAt: new Date(), errorMessage: null },
    });
  }
  for (const r of rows) {
    await writeAudit({
      eventType: "order_user.cancelled",
      actorType: "system",
      targetType: "order_user",
      targetId: r.id,
      targetLabel: email,
      adminAccountId: pool.id,
      payload: { orderId: r.orderId, reason: "deleted first during the cancel, to free a seat for our admin" },
    });
  }
  await recordPoolEvent({ adminAccountId: pool.id, eventType: SEAT_FREED, clientLabel: domain, adminEmail: email, detail });
  return { id: "", email, domain, at };
}

/** Other addresses on the sub-domain for our operator: the same name with a number. */
function alternateAddresses(preferred: string, sub: string): string[] {
  const local = (preferred.split("@")[0] ?? "admin").replace(/-\d+$/, "");
  const out = new Set<string>();
  while (out.size < 3) out.add(`${local}-${100 + randomInt(900)}@${sub}`);
  return [...out];
}

/** A display name from the address: s-patel@… → "S Patel". */
function operatorName(email: string): { givenName: string; familyName: string } {
  const parts = (email.split("@")[0] ?? "")
    .split(/[-._+]+/)
    .filter((p) => p && !/^\d+$/.test(p));
  const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
  return {
    givenName: cap(parts[0] ?? "Pool"),
    familyName: parts.length > 1 ? parts.slice(1).map(cap).join(" ") : "Admin",
  };
}

/**
 * The switch. Our operator gets a new password, set acting as a super admin the system
 * works through right now (a way-in account in use, the admin the fresh account was made
 * through, the client's admin, another admin of the client on record; our operator itself
 * only when none of them works), so nobody else knows it; a recovery email or phone the
 * client set on it meanwhile is cleared by the same account (best effort: securing the
 * pool checks it again). Extra accounts an interrupted try of this hand-back left are
 * deleted. Then impersonationEmail (and the console sign-in) move to our operator, and
 * its Google id is recorded; the password is saved only once Google has it. A way-in
 * account used meanwhile (stone) is deleted afterwards and journaled.
 */
async function switchToOperator(
  pool: AdminAccount,
  fresh: OperatorRecord,
  stone: string | null,
  note = "",
  actor: string | null = null,
  recycle?: RecycleMode,
): Promise<HandbackStepResult> {
  const data = { operator: fresh, ...(stone ? { stone } : {}) };
  const password = generateTemporaryPassword();
  const refused: string[] = [];
  const tried = new Set<string>();
  /** `actAs` when it set the password, else null (each account is tried once). */
  const trySet = async (actAs: string | null | undefined): Promise<string | null> => {
    if (!actAs || tried.has(norm(actAs))) return null;
    const who = norm(actAs);
    tried.add(who);
    try {
      await callGoogleApi(who, ({ directory }) =>
        directory.users.update({ userKey: fresh.email, requestBody: { password, changePasswordAtNextLogin: false } }),
      );
      return who;
    } catch (e) {
      refused.push(`acting as ${who}: ${errMessage(e)}`);
      return null;
    }
  };
  await assertPoolLockHeld(pool.id);
  let setBy: string | null = null;
  for (const actAs of [stone, actor, pool.impersonationEmail]) {
    setBy = await trySet(actAs);
    if (setBy) break;
  }
  if (!setBy) setBy = await trySet(await workingRecordedClientAdmin(pool, norm(pool.impersonationEmail)));
  if (!setBy) setBy = await trySet(fresh.email);
  const reset = setBy !== null;
  const recoveryNote = setBy && setBy !== fresh.email ? await clearRecoveryAs(setBy, fresh.email) : "";
  if (!reset) {
    return {
      status: "failed",
      message: (
        `${note}Could not give our admin ${fresh.email} a new password (${refused.join("; ")}). The system tries again. ` +
        `If this keeps failing: set a password for ${fresh.email} in this workspace's Admin console, enter ${fresh.email} ` +
        `and that password as the pool's admin in Edit pool, then press Retry on this task.`
      ).slice(0, 1000),
      data,
    };
  }
  const extras = await removeOwnExtras(pool, fresh);
  const clientAdmin = pool.impersonationEmail;
  // A recycle: the pool stops carrying the client's identity. Its domain and primary email
  // become our sub-domain (the workspace primary now) and our admin, so the client's
  // domain and admin are free to be added again as a new pool, and the domain is never
  // taken for this pool's own. (Both are unique: kept as they are in the odd case another
  // pool already holds one of them.)
  const identity =
    recycle &&
    !(await prisma.adminAccount.findFirst({
      where: { id: { not: pool.id }, OR: [{ domain: recycle.sub }, { primaryEmail: fresh.email }] },
      select: { id: true },
    }))
      ? { domain: recycle.sub, primaryEmail: fresh.email }
      : {};
  // The switch, as a compare-and-set on who runs the pool: it also clears a pending
  // removal, which must never name our fresh operator.
  await assertPoolLockHeld(pool.id);
  const switched = await prisma.adminAccount.updateMany({
    where: { id: pool.id, impersonationEmail: pool.impersonationEmail },
    data: {
      impersonationEmail: fresh.email,
      consoleEmail: fresh.email,
      placeholderEmail: fresh.email,
      password,
      consolePassword: null,
      operatorGoogleId: fresh.googleUserId,
      operatorRemovalPending: false,
      // a recycle: the sub-domain is the pool's from now on (a recycled pool of ours), and
      // the recovery email kept for signing in as the client's admin is no use any more
      ...(recycle ? { placeholderDomain: recycle.sub, recoveryEmail: null, ...identity } : {}),
    },
  });
  if (switched.count === 0) {
    return { status: "waiting", message: `${note}The pool changed while our admin was being brought back; trying again shortly`, data };
  }
  forgetGoogleClient(fresh.email);
  await recordPoolEvent(
    recycle
      ? {
          adminAccountId: pool.id,
          eventType: "operator_created",
          adminEmail: fresh.email,
          detail: `Our admin ${fresh.email} is created on ${recycle.sub} as super admin; the system works through it now instead of the client's admin ${clientAdmin}. Every user of the client (its admin too) and the client's domains are removed next.`,
        }
      : {
          adminAccountId: pool.id,
          eventType: "operator_restored",
          adminEmail: fresh.email,
          detail: `Our admin ${fresh.email} is back as super admin; the system works through it again instead of the client's admin ${clientAdmin}. The client's users and domain are removed next.`,
        },
  );
  let after = extras + recoveryNote;
  if (stone && stone !== fresh.email) {
    after += await removeWayIn({ ...pool, impersonationEmail: fresh.email, consoleEmail: fresh.email }, fresh.email, stone);
  }
  const inCharge = recycle ? `Our admin ${fresh.email} is created and in charge.` : `Our admin ${fresh.email} is back in charge.`;
  return { status: "done", message: `${note}${inCharge}${after}`.slice(0, 1000), data };
}

/**
 * Clear a recovery email or phone someone set on our operator `email` (the client, while
 * its admins had super admin rights beside it), acting as `actAs`, another super admin.
 * Only the fields that are set are sent. Best effort: securing the pool before it is
 * offered again checks them once more. Returns a note for the step's message.
 */
async function clearRecoveryAs(actAs: string, email: string): Promise<string> {
  try {
    const me = await callGoogleApi(actAs, ({ directory }) =>
      directory.users.get({ userKey: email, fields: "recoveryEmail,recoveryPhone" }),
    );
    const clear = {
      ...(me.data.recoveryEmail ? { recoveryEmail: "" } : {}),
      ...(me.data.recoveryPhone ? { recoveryPhone: "" } : {}),
    };
    if (Object.keys(clear).length === 0) return "";
    await callGoogleApi(actAs, ({ directory }) => directory.users.update({ userKey: email, requestBody: clear }));
    return ` A recovery email or phone set on it meanwhile was cleared.`;
  } catch (e) {
    logger.warn({ err: e, email }, "could not clear our operator's recovery details at the switch");
    return "";
  }
}

/**
 * Accounts an interrupted try of this hand-back created besides our operator (they carry
 * its mark): deleted acting as our operator, before the switch. Returns a note for the
 * step's message.
 */
async function removeOwnExtras(pool: AdminAccount, fresh: OperatorRecord): Promise<string> {
  let marks: HandbackMarks;
  try {
    marks = await readHandbackMarks(pool.id);
  } catch (e) {
    logger.warn({ err: e, adminAccountId: pool.id }, "could not read the hand-back's marks to remove extra accounts");
    return "";
  }
  let note = "";
  for (const email of new Set(marks.creating.map((m) => m.email))) {
    if (email === fresh.email) continue;
    let account: admin_directory_v1.Schema$User | null;
    try {
      account = await getUserOrNull(fresh.email, email);
    } catch (e) {
      logger.warn({ err: e, email }, "could not check an address this hand-back tried for our admin");
      continue;
    }
    if (!account || account.id === fresh.googleUserId || !carriesOwnMark(account, email, marks.creating)) continue;
    await assertPoolLockHeld(pool.id);
    const gone = await deleteAccount(fresh.email, email, { demote: account.isAdmin === true });
    forgetGoogleClient(email);
    if (gone.ok) {
      await recordPoolEvent({
        adminAccountId: pool.id,
        eventType: "operator_replaced",
        adminEmail: email,
        detail: `${email}, an extra account of ours left by an interrupted try of this cancel, was deleted (acting as ${fresh.email}, our admin now).`,
      });
      note += ` ${email}, an extra account of ours left by an interrupted try, was deleted.`;
    } else {
      note += ` ${email}, an extra account of ours left by an interrupted try, could not be deleted (${gone.error}); delete it in the Admin console.`;
    }
  }
  return note;
}

/** Domains the client keeps on the pool: live order domains not being cancelled, and live client domains. */
async function clientKeepsDomains(adminAccountId: string): Promise<boolean> {
  const [orderDomains, clientDomains] = await Promise.all([
    prisma.orderDomain.count({
      where: { adminAccountId, removedAt: null, status: { notIn: ["cancelled", "cancelling"] } },
    }),
    prisma.clientDomain.count({ where: { adminAccountId, removedAt: null } }),
  ]);
  return orderDomains + clientDomains > 0;
}

/**
 * Delete the way-in account staff made by hand (stone), acting as `actAs`, once our
 * operator is back, and journal it: way_in_removed (with an audit row), or
 * way_in_remove_failed saying what to do. Never the account the pool runs through.
 * While the client keeps other domains on the pool the account could be the client's
 * (one of its super admins could have made it), so it is only made a regular user and
 * kept, and staff are told (way_in_kept). Returns a note for the step's message.
 */
async function removeWayIn(pool: AdminAccount, actAs: string, stone: string): Promise<string> {
  const way = norm(stone);
  if (isRunAsEmail(pool, way) || way === norm(actAs)) return "";
  await assertPoolLockHeld(pool.id);
  if (await clientKeepsDomains(pool.id)) {
    let refused: string | null = null;
    try {
      await callGoogleApi(actAs, ({ directory }) =>
        directory.users.makeAdmin({ userKey: way, requestBody: { status: false } }),
      );
    } catch (e) {
      if (googleStatus(e) !== 404) refused = errMessage(e);
    }
    await recordPoolEventOnce({
      adminAccountId: pool.id,
      eventType: "way_in_kept",
      adminEmail: way,
      detail: (
        `${way}, used to get back in while no admin of the client worked, ${refused ? `could not be made a regular user (${refused})` : "was made a regular user"} but not deleted: ` +
        `the client keeps other domains on this pool, so the account could be the client's. If staff made it, delete it in this workspace's Google Admin console.`
      ).slice(0, 1000),
    });
    return ` ${way}, used to get back in, was ${refused ? "not made a regular user" : "made a regular user"} and kept (the client keeps other domains here); if staff made it, delete it in the Admin console.`;
  }
  const gone = await deleteAccount(actAs, way);
  forgetGoogleClient(way);
  if (gone.ok) {
    await recordPoolEvent({
      adminAccountId: pool.id,
      eventType: "way_in_removed",
      adminEmail: way,
      detail: gone.missing
        ? `${way}, made by hand to get back in while the client's admin did not work, is no longer in the workspace.`
        : `${way}, made by hand to get back in while the client's admin did not work, was deleted (acting as ${actAs}).`,
    });
    await writeAudit({
      eventType: "pool.way_in_deleted",
      actorType: "system",
      targetType: "admin_account",
      targetId: pool.id,
      targetLabel: way,
      adminAccountId: pool.id,
      payload: { actingAs: actAs },
    });
    return ` ${way}, used to get back in, was deleted.`;
  }
  await recordPoolEventOnce({
    adminAccountId: pool.id,
    eventType: "way_in_remove_failed",
    adminEmail: way,
    detail: `${way}, made by hand to get back in, could not be deleted (${gone.error}); delete it in this workspace's Admin console.`.slice(0, 1000),
  });
  return ` ${way}, used to get back in, could not be deleted (${gone.error}); delete it in the Admin console.`;
}

/**
 * A way-in account the last hand-back used (way_in_used since the pool's newest hand-over)
 * that was not deleted yet, because the run stopped right after the switch: deleted now,
 * acting as our operator in charge (removeWayIn). For a hand-back step that finds our
 * operator already in charge. Returns a note for the step's message.
 */
async function finishWayIn(pool: AdminAccount): Promise<string> {
  if (!operatorOnSubdomain(pool)) return "";
  const start = await prisma.adminPoolEvent.findFirst({
    where: { adminAccountId: pool.id, eventType: "operator_handed_over" },
    orderBy: { createdAt: "desc" },
    select: { createdAt: true },
  });
  const rows = await prisma.adminPoolEvent.findMany({
    where: {
      adminAccountId: pool.id,
      eventType: { in: ["way_in_used", "way_in_removed", "way_in_kept"] },
      ...(start ? { createdAt: { gt: start.createdAt } } : {}),
    },
    orderBy: { createdAt: "asc" },
    take: 50,
    select: { eventType: true, adminEmail: true },
  });
  const open = new Set<string>();
  for (const r of rows) {
    if (!r.adminEmail) continue;
    if (r.eventType === "way_in_used") open.add(norm(r.adminEmail));
    else open.delete(norm(r.adminEmail));
  }
  let note = "";
  for (const way of open) note += await removeWayIn(pool, pool.impersonationEmail, way);
  return note;
}
