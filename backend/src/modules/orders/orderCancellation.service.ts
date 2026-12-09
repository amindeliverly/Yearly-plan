import type { AdminAccount, OrderDomain, OrderUser } from "@prisma/client";
import { prisma } from "../../lib/database.js";
import { callGoogleApi, skuFor } from "../../lib/googleApiClient.js";
import { NotFoundError, ConflictError, PoolAccessError } from "../../lib/errors.js";
import { logger } from "../../lib/logger.js";
import { LockLostError } from "../../lib/redisLock.js";
import { writeAudit } from "../audit/audit.service.js";
import { CLOSED_ORDER_STATUSES, refreshOrderStatus, whileClosingOrder } from "./orderProvisioningEngine.js";
import { recordPoolEvent, recordPoolEventOnce } from "../admins/poolEvent.service.js";
import { secureIdleOperator } from "../admins/poolSecure.service.js";
import {
  LIVE_ORDER_DOMAIN,
  markPoolIdleIfEmpty,
  isPoolEmpty,
  isDomainPrimaryStrict,
  purgeDomainUsers,
} from "../admins/adminRotation.service.js";
import {
  ACCESS_PROBLEMS,
  classifyAccessError,
  googleStatus,
  isLegacyPool,
  isRecycledPool,
  isRunAsEmail,
  operatorOnSubdomain,
  recycledSubdomain,
  runsAsClientAdmin,
} from "../admins/poolOperator.js";
import {
  POOL_LOCK_WAIT_MS,
  assertPoolLockHeld,
  handOverPool,
  migrationInFlight,
  migrationInFlightTask,
  probeAdminAccess,
  withPoolLock,
  type InFlightTask,
} from "../admins/poolHandover.service.js";
import { pickRecycleSubdomain, readRecycleScope } from "../admins/poolRecycle.service.js";
import { createMigrationRun, enqueueMigrationTask } from "../migrations/migration.service.js";
import { taskKindOf } from "../migrations/migrationKinds.js";
import { removeGoogleVerificationTxt } from "../../lib/dns/index.js";
import { dnsAccountForDomain } from "./domainVerify.service.js";
import { auditPool } from "../poolAudit/poolAudit.service.js";
import { syncAdminLicense } from "../licenses/license.service.js";

interface ActorInfo {
  actorId?: string;
  actorEmail?: string;
}

/** Google's refusal to remove a domain whose users were deleted moments ago (they still count for a few minutes). */
const USERS_STILL_COUNTED = /user still exists in the domain/i;

const POOL_BUSY =
  "Another job is working on this pool right now (users being placed, the pool being handed to or back from its client, or another cancel on it, maybe one this page sent a moment ago) and did not finish in time. Try again in a minute.";

/**
 * A whole-order or project cancel that could not cancel every domain (a 409 naming each).
 * `busyOnly`: each domain refused was refused only because its pool was busy (POOL_BUSY),
 * which clears up by itself in a minute.
 */
export class CancelIncompleteError extends ConflictError {
  constructor(
    message: string,
    readonly busyOnly: boolean,
  ) {
    super(message);
    this.name = "CancelIncompleteError";
  }
}

/**
 * How long one staff request (a cancel) waits in all for pools other jobs are working
 * on. The dashboard gives up after 30 s and the Google work of the cancel comes on top,
 * so a whole-order or project cancel shares this wait between its domains; a domain
 * whose pool is still busy after it is reported busy, by name.
 */
const REQUEST_LOCK_BUDGET_MS = Math.min(POOL_LOCK_WAIT_MS, 8_000);

/** The lock wait left before `deadline` (a request's budget, see REQUEST_LOCK_BUDGET_MS). */
const lockWaitUntil = (deadline: number) => Math.max(0, deadline - Date.now());

/**
 * The domain is removed from Google and cancelled, but its recycled pool is not offered
 * to new clients yet: securing our admin before that failed (settleRemovedDomain's
 * notIdle, which says why and what to do). A 409 so staff see it; cancelling the domain
 * again (Finish cancel) tries the securing again, and the domain-verify sweep tries it
 * every few minutes. A whole-order or project cancel counts the domain as cancelled and
 * returns the message in `poolsNotAvailable`.
 */
class PoolNotAvailableError extends ConflictError {
  constructor(message: string) {
    super(message);
    this.name = "PoolNotAvailableError";
  }
}

/** Refuse to delete the account the pool runs through. */
function assertNotRunAs(pool: AdminAccount, email: string): void {
  if (!isRunAsEmail(pool, email)) return;
  if (runsAsClientAdmin(pool)) {
    throw new ConflictError(
      `The system works in this workspace through ${email}, the client's admin, so it can't be deleted on its own. Cancel the domain or the whole order instead: our admin is brought back first, then this user is removed.`,
    );
  }
  if (!isRecycledPool(pool)) {
    throw new ConflictError(
      isLegacyPool(pool)
        ? `The system works in this workspace through ${email}, the client's admin, so it can't be deleted on its own.`
        : `The system works in this workspace through ${email}, the client's admin, so it can't be deleted on its own. Cancel the client's domains (or the whole order) instead: the workspace is recycled, our admin is created first, then this user is removed with the client's other users.`,
    );
  }
  throw new ConflictError(
    "This user is the pool's operator admin. The system manages the pool through it, so it can't be cancelled.",
  );
}

/**
 * Cancel a single user — revoke their license + delete their Google account.
 * Other users in the same domain stay active. The account the pool runs through (our
 * operator, or the client's admin on a recycled pool the client holds) can never be
 * cancelled on its own.
 */
export async function cancelOrderUser(orderUserId: string, actor: ActorInfo = {}) {
  const u = await prisma.orderUser.findUnique({
    where: { id: orderUserId },
    include: { adminAccount: true },
  });
  if (!u) throw new NotFoundError("OrderUser");
  if (u.status === "deleted") {
    throw new ConflictError("User already cancelled");
  }
  if (!u.adminAccount) {
    throw new Error("User has no admin pool — cannot cancel via API");
  }
  assertNotRunAs(u.adminAccount, u.email);
  if (!isRecycledPool(u.adminAccount)) return deleteOrderUser(u, u.adminAccount, actor);

  // Who runs a recycled pool changes on hand-over and hand-back: decide under its lock.
  const poolId = u.adminAccount.id;
  const locked = await withPoolLock(
    poolId,
    async () => {
      const pool = await prisma.adminAccount.findUnique({ where: { id: poolId } });
      if (!pool) throw new NotFoundError("Admin account");
      assertNotRunAs(pool, u.email);
      await assertPoolLockHeld(poolId);
      return deleteOrderUser(u, pool, actor);
    },
    { waitMs: REQUEST_LOCK_BUDGET_MS },
  );
  if (!locked.acquired) throw new ConflictError(POOL_BUSY);
  return locked.value;
}

/**
 * Revoke the license, demote and delete one order user in Google, acting as the
 * account the pool runs through, then record it. Callers check that the user is not
 * that account.
 */
async function deleteOrderUser(u: OrderUser, pool: AdminAccount, actor: ActorInfo) {
  const impersonationEmail = pool.impersonationEmail;
  const sku = skuFor(pool);
  const errors: string[] = [];

  // 1. Revoke license. Google refuses this while the workspace has automatic licensing
  //    on; a deleted account gives its license back anyway, so that error only counts
  //    when the account stays.
  let licenseError: string | null = null;
  try {
    await callGoogleApi(impersonationEmail, async ({ licensing }) => {
      await licensing.licenseAssignments.delete({
        productId: sku.productId,
        skuId: sku.skuId,
        userId: u.email,
      });
    });
  } catch (err) {
    if (googleStatus(err) !== 404) licenseError = `license revoke: ${(err as Error).message}`;
  }

  // 1b. If this user holds the workspace super-admin role, demote it first —
  // Google refuses to delete a user who still has administrator privileges,
  // which would otherwise block BOTH the user delete AND the domain removal.
  if (u.isWorkspaceAdmin) {
    try {
      await callGoogleApi(impersonationEmail, async ({ directory }) => {
        await directory.users.makeAdmin({ userKey: u.email, requestBody: { status: false } });
      });
    } catch (err) {
      if (googleStatus(err) !== 404) errors.push(`admin demote: ${(err as Error).message}`);
    }
  }

  // 2. Delete user. Only a real delete (or an account that is already gone) marks the
  //    user deleted, so a failed delete is not reported as done.
  let removed = true;
  try {
    await callGoogleApi(impersonationEmail, async ({ directory }) => {
      await directory.users.delete({ userKey: u.email });
    });
  } catch (err) {
    if (googleStatus(err) !== 404) {
      removed = false;
      errors.push(`user delete: ${(err as Error).message}`);
    }
  }
  if (licenseError && !removed) errors.unshift(licenseError);

  await prisma.orderUser.update({
    where: { id: u.id },
    data: removed
      ? {
          status: "deleted",
          deletedAt: new Date(),
          errorMessage: errors.length > 0 ? errors.join("; ") : null,
        }
      : { errorMessage: errors.join("; ") },
  });

  await writeAudit({
    eventType: "order_user.cancelled",
    actorType: "staff",
    actorId: actor.actorId,
    actorEmail: actor.actorEmail,
    targetType: "order_user",
    targetId: u.id,
    targetLabel: u.email,
    adminAccountId: u.adminAccountId,
    payload: { orderId: u.orderId, errors },
    severity: errors.length > 0 ? "warning" : "info",
  });

  // The domain's own status is settled only by the domain cancel. Marking it cancelled
  // when its last user went used to make finalizeClientDomainRemoval skip the removal.
  await refreshOrderStatus(u.orderId, { actor });

  return { ok: errors.length === 0, errors };
}

type DomainWithUsers = OrderDomain & { users: OrderUser[] };

/**
 * Cancel a whole domain: delete every user on it (the ones we created and any the
 * client created), then remove the domain from the pool. The account the pool runs
 * through is never deleted.
 *
 * A client's own workspace ("Client A", added as a client pool: the client's domain is
 * the workspace primary) is recycled when the cancel takes the client's last live
 * domain on the pool (one domain, or every domain of a whole-order or project cancel):
 * Google will not delete a primary domain, so this ENQUEUES a pool_recycle MigrationTask
 * (grouped in a MigrationRun) and parks the domains in `cancelling`. The migration
 * runner makes our sub-domain the primary (browser), creates our admin on it, then
 * removes every user (the client's admin too) and domain of the client, with full
 * per-step observability. Nothing is deleted before that. While the client keeps
 * other live domains on the pool, its primary domain is refused (cancel those too, or
 * the whole order), and a secondary domain is removed immediately.
 *
 * A legacy pool (added before pool types existed) is never recycled: the cancel of its
 * primary domain is refused, nothing is changed. Its secondary domains are removed
 * immediately, as before.
 *
 * On a recycled pool the client holds, the system runs through the client's admin, so
 * the cancel is a client_handback MigrationTask instead: our admin is brought back
 * first, then the users and the domain are removed. Nothing is verified for it. When
 * our operator runs the pool but Google refuses it (the client deleted or demoted it
 * while it held the pool beside the client's admin), the pool is handed to an admin of
 * the client the system can act through, and the cancel becomes that hand-back.
 *
 * A domain without a pool (the pool was deleted) has nothing the system could remove
 * in Google: it is only marked cancelled.
 *
 * `opts.migrationRunId` attaches the task to an existing run (project-wide cancel).
 * `opts.lockDeadline` ends the wait for a busy pool (a whole-order or project cancel
 * shares one wait between its domains); by default the request's own budget.
 * `opts.alsoCancelling`: the other order domains the same request cancels (a whole-order
 * or project cancel), so a client's own workspace whose every domain goes is recycled.
 */
export async function cancelOrderDomain(
  orderDomainId: string,
  actor: ActorInfo = {},
  opts: CancelDomainOptions = {},
) {
  const od = await prisma.orderDomain.findUnique({
    where: { id: orderDomainId },
    include: { adminAccount: true, users: true },
  });
  if (!od) throw new NotFoundError("OrderDomain");
  if (od.status === "cancelled") {
    // A recycled pool's cancel whose end did not finish (the run stopped right after the
    // removal was recorded, or securing our admin failed): pressing cancel again (Finish
    // cancel) finishes it, under the pool's lock. Otherwise nothing is left to do.
    if (od.removedAt && od.adminAccount && (await poolCancelUnfinished(od.adminAccount))) {
      return finishRemovedDomain(od, od.adminAccount, opts.lockDeadline);
    }
    throw new ConflictError("Domain already cancelled");
  }
  if (!od.adminAccount) return cancelWithoutPool(od, actor);
  const admin = od.adminAccount;

  // A queued recycle or hand-back finishes this cancel by itself.
  if (od.status === "cancelling") {
    const activeTask = await prisma.migrationTask.findFirst({
      where: { orderDomainId: od.id, status: { in: ["pending", "running", "waiting"] } },
      select: { id: true },
    });
    if (activeTask) {
      throw new ConflictError("This domain's recycle is already running. Follow it on the Migrations page.");
    }
  }

  // A recycle of this client's workspace removes every domain of the client.
  const recycle = await recycleInFlight(admin.id);
  if (recycle) return joinRecycle(od, recycle);

  // The client holds this recycled pool: hand it back first (the migration runner).
  if (runsAsClientAdmin(admin)) return queueClientHandback(od, admin, actor, opts);
  // A legacy pool: as before, but its primary domain is refused (it is never recycled).
  if (isLegacyPool(admin)) return cancelDomainNow(od, admin, actor, opts);
  if (!isRecycledPool(admin)) {
    // A client's own workspace: decide and queue under the pool's lock, so two cancels of
    // the client's domains never queue two recycles.
    const locked = await withPoolLock(
      admin.id,
      async () => {
        const pool = await prisma.adminAccount.findUnique({ where: { id: admin.id } });
        if (!pool) throw new NotFoundError("Admin account");
        const now = await prisma.orderDomain.findUnique({ where: { id: od.id }, include: { users: true } });
        if (!now || now.status === "cancelled") {
          return { ok: true, usersCancelled: 0, otherUsersDeleted: 0, note: `${od.domain} was cancelled meanwhile` };
        }
        const queued = await recycleInFlight(pool.id);
        if (queued) return joinRecycle(now, queued);
        if (isRecycledPool(pool)) throw new ConflictError(POOL_BUSY);
        return cancelOnClientPool(now, pool, actor, opts);
      },
      { waitMs: lockWaitUntil(opts.lockDeadline ?? Date.now() + REQUEST_LOCK_BUDGET_MS) },
    );
    if (!locked.acquired) throw new ConflictError(POOL_BUSY);
    return locked.value;
  }

  // Our operator runs this recycled pool, and a placement may hand it over at any
  // moment: decide and delete under the pool's lock (waiting a little for a placement
  // that holds it).
  const locked = await withPoolLock(
    admin.id,
    async () => {
      const pool = await prisma.adminAccount.findUnique({ where: { id: admin.id } });
      if (!pool) throw new NotFoundError("Admin account");
      // Another cancel of this domain may have finished or queued it while this one
      // waited for the lock (staff pressing again): never cancel or queue it twice.
      const now = await prisma.orderDomain.findUnique({ where: { id: od.id }, include: { users: true } });
      if (!now || now.status === "cancelled") {
        return { ok: true, usersCancelled: 0, otherUsersDeleted: 0, note: `${od.domain} was cancelled meanwhile` };
      }
      const queued = now.status === "cancelling" ? await openTaskOf(od.id) : null;
      if (queued) {
        return { ok: true, deferred: true, migrationTaskId: queued, usersCancelled: 0, otherUsersDeleted: 0, errors: [] as string[] };
      }
      // a recycle of the pool queued meanwhile removes this domain too
      const recycling = await recycleInFlight(pool.id);
      if (recycling) return joinRecycle(now, recycling);
      if (runsAsClientAdmin(pool)) return queueClientHandback(now, pool, actor, opts);
      try {
        return await cancelDomainNow(now, pool, actor, opts);
      } catch (e) {
        if (!(e instanceof PoolAccessError)) throw e;
        return handBackThroughClientAdmin(now, pool, actor, opts, e);
      }
    },
    { waitMs: lockWaitUntil(opts.lockDeadline ?? Date.now() + REQUEST_LOCK_BUDGET_MS) },
  );
  if (!locked.acquired) throw new ConflictError(POOL_BUSY);
  return locked.value;
}

export interface CancelDomainOptions {
  migrationRunId?: string;
  lockDeadline?: number;
  /** order domains the same request cancels too (a whole-order or project cancel) */
  alsoCancelling?: ReadonlySet<string>;
}

/**
 * The pool recycle working on this pool (migrationInFlightTask): one queued, running or
 * waiting, or one that failed while a domain it set out to remove is still being
 * cancelled. Null when there is none, when the task in flight is of another kind, or when
 * the recycle has nothing left to do (its domains are gone and the pool went on without
 * it: readRecycleScope).
 */
async function recycleInFlight(adminAccountId: string): Promise<InFlightTask | null> {
  const task = await migrationInFlightTask(adminAccountId);
  if (task?.kind !== "pool_recycle") return null;
  return (await readRecycleScope(task.id))?.movedOn ? null : task;
}

/**
 * A domain of a pool whose recycle is queued or running: the recycle removes every
 * domain of the client, so the domain is added to what it removes (its orderDomainIds),
 * marked as being cancelled and left to it. A recycle that stopped (failed) is not queued
 * again: the domain joins it the same way, and staff press Retry on it.
 */
async function joinRecycle(od: { id: string; orderId: string; domain: string }, task: InFlightTask) {
  await prisma.$executeRaw`
    UPDATE migration_tasks
    SET order_domain_ids = array_append(COALESCE(order_domain_ids, ARRAY[]::text[]), ${od.id}::text)
    WHERE id = ${task.id} AND NOT (${od.id}::text = ANY(COALESCE(order_domain_ids, ARRAY[]::text[])))`;
  await prisma.orderDomain.updateMany({
    where: { id: od.id, removedAt: null, status: { not: "cancelled" } },
    data: { status: "cancelling", verifyLastError: null },
  });
  await refreshOrderStatus(od.orderId);
  const stopped =
    task.status === "failed"
      ? ` That recycle stopped: fix what it says on the Migrations page and press Retry there to finish it.`
      : "";
  return {
    ok: true,
    deferred: true,
    migrationTaskId: task.id,
    usersCancelled: 0,
    otherUsersDeleted: 0,
    errors: [] as string[],
    note: `${od.domain} is removed by the recycle of its pool (migration task ${task.id.slice(0, 8)}, started for ${task.clientDomain}), which removes every domain of the client.${stopped}`,
  };
}

/**
 * The live order domains of a pool that a cancel of `od` leaves in place: not `od`, nor
 * another order's record of the same domain (an add-on order of users: the domain leaves
 * Google with all of them), nor one the same request cancels, nor one being cancelled
 * already.
 */
async function keptLiveDomains(adminAccountId: string, od: { id: string; domain: string }, alsoCancelling?: ReadonlySet<string>) {
  const live = await prisma.orderDomain.findMany({
    where: { adminAccountId, ...LIVE_ORDER_DOMAIN },
    select: { id: true, domain: true, status: true },
    orderBy: { domain: "asc" },
  });
  const same = od.domain.trim().toLowerCase();
  return live.filter(
    (d) => d.id !== od.id && d.domain.trim().toLowerCase() !== same && !alsoCancelling?.has(d.id) && d.status !== "cancelling",
  );
}

/** The cancel of a client's primary domain while it keeps other live domains on the pool. */
function keepsOtherDomains(domain: string, kept: Array<{ domain: string }>): string {
  const names = kept.map((d) => d.domain);
  return `${domain} is this workspace's primary domain, and the client still has ${names.length === 1 ? "another live domain" : "other live domains"} on this pool (${names.join(", ")}). The primary domain goes only with the client's last domain, when the pool is recycled: cancel ${names.length === 1 ? "that domain" : "those domains"} first, or cancel the whole order. Nothing was deleted.`;
}

/**
 * A domain of a client's own workspace (added as a client pool), under the pool's lock:
 * the cancel that takes the client's last live domain recycles the pool; otherwise a
 * secondary domain is removed now and the primary domain is refused (cancelDomainNow).
 */
async function cancelOnClientPool(od: DomainWithUsers, pool: AdminAccount, actor: ActorInfo, opts: CancelDomainOptions) {
  const kept = await keptLiveDomains(pool.id, od, opts.alsoCancelling);
  if (kept.length === 0) return queuePoolRecycle(od, pool, actor, opts);
  return cancelDomainNow(od, pool, actor, opts);
}

/**
 * Queue the pool_recycle task of a client's own workspace whose client leaves it (no
 * other live domain stays). Nothing is deleted here. Refused up front, saying why, when
 * no sub-domain of ours can become the primary (no usable System Domain or DNS zone),
 * or when the browser could not sign in as the client's admin for want of its password,
 * or when that sub-domain is recorded as one of the client's domains (the pool looks like
 * one of ours recorded as a client's workspace).
 * A recycled pool our admin runs whose client made its domain primary is recycled the
 * same way (its sub-domain is made primary again). The pool's live domains are all
 * marked as being cancelled and listed on the task (orderDomainIds): it removes every
 * one of them, and nothing else.
 */
async function queuePoolRecycle(od: DomainWithUsers, pool: AdminAccount, actor: ActorInfo, opts: CancelDomainOptions) {
  let sub: string;
  let primary = false;
  const own = recycledSubdomain(pool);
  if (own) {
    sub = own;
  } else {
    let pick: Awaited<ReturnType<typeof pickRecycleSubdomain>>;
    try {
      pick = await pickRecycleSubdomain(pool);
    } catch (e) {
      throw lostAccessError(od.domain, pool, e) ?? e;
    }
    if (!pick.ok) throw new ConflictError(pick.reason);
    sub = pick.sub;
    primary = pick.primary;
  }
  if (!primary && !(pool.consolePassword || pool.password)) {
    const login = pool.consoleEmail || pool.impersonationEmail;
    throw new ConflictError(
      `The recycle makes ${sub} this workspace's primary domain by signing in to the Admin console as ${login}, but no password is saved for it. Enter it in Edit pool (Password, and the recovery email if Google asks for one), then cancel again. Nothing was deleted.`,
    );
  }
  const going = await prisma.orderDomain.findMany({
    where: { adminAccountId: pool.id, ...LIVE_ORDER_DOMAIN },
    select: { id: true, domain: true, orderId: true },
    orderBy: { domain: "asc" },
  });
  // Our sub-domain stays the workspace primary: one recorded as a client's domain (a pool
  // of ours added as a client's workspace, or our sub-domain the client was given) would
  // be removed with the client's, which Google refuses. Nothing is queued.
  const recordedSub = [od, ...going].find((d) => d.domain.trim().toLowerCase() === sub.trim().toLowerCase());
  if (recordedSub) {
    throw new ConflictError(
      `The recycle would make ${sub}, a sub-domain of ours already in this workspace, its primary domain, but ${sub} is recorded as one of this client's domains: this pool looks like one of ours recorded as a client's workspace, so recycling it would try to remove our own sub-domain. Nothing was deleted. Check the pool's records (its type and the order holding ${sub}) before cancelling.`,
    );
  }
  const runId =
    opts.migrationRunId ??
    (await createMigrationRun({
      label: `Recycle ${od.domain}`,
      kind: "pool_recycle",
      projectName: pool.projectName,
      actorId: actor.actorId,
      actorEmail: actor.actorEmail,
    })).id;
  await assertPoolLockHeld(pool.id);
  const task = await enqueueMigrationTask({
    migrationRunId: runId,
    adminAccountId: pool.id,
    orderDomainId: od.id,
    // what it removes, and nothing else: a client placed on the pool later is never touched
    orderDomainIds: [od.id, ...going.map((d) => d.id)],
    clientDomain: od.domain,
    targetSubdomain: sub,
    kind: "pool_recycle",
  });
  await prisma.orderDomain.updateMany({
    where: { id: { in: [od.id, ...going.map((d) => d.id)] }, removedAt: null, status: { not: "cancelled" } },
    data: { status: "cancelling", verifyLastError: null },
  });
  const domains = [...new Set([od.domain, ...going.map((d) => d.domain)])];
  await recordPoolEvent({
    adminAccountId: pool.id,
    eventType: "migration_enqueued",
    clientLabel: od.domain,
    detail: `Recycle queued (migration task ${task.id.slice(0, 8)}): ${sub} becomes the primary domain, our admin is created on it, then every user of the client (its admin ${pool.impersonationEmail} too) and the client's domains (${domains.join(", ")}) are removed, and the pool becomes ours for new clients.`.slice(0, 1000),
  });
  for (const orderId of new Set([od.orderId, ...going.map((d) => d.orderId)])) await refreshOrderStatus(orderId);
  logger.info({ domain: od.domain, taskId: task.id, sub }, "client's own workspace cancelled → pool recycle enqueued");
  return {
    ok: true,
    deferred: true,
    migrationTaskId: task.id,
    usersCancelled: 0,
    otherUsersDeleted: 0,
    errors: [] as string[],
  };
}

/**
 * Finish the cancel of a removed domain on `pool` (see poolCancelUnfinished), under the
 * pool's lock: secure our admin and mark the pool available (settleRemovedDomain).
 * PoolNotAvailableError when securing fails again, with why and what to do.
 */
async function finishRemovedDomain(od: { id: string; domain: string }, pool: AdminAccount, lockDeadline?: number) {
  const settled = await withPoolLock(pool.id, () => settleRemovedDomain(od.id), {
    waitMs: lockWaitUntil(lockDeadline ?? Date.now() + REQUEST_LOCK_BUDGET_MS),
  });
  if (!settled.acquired) throw new ConflictError(POOL_BUSY);
  if (settled.value.notIdle) throw new PoolNotAvailableError(settled.value.notIdle);
  const now = await prisma.adminAccount.findUnique({ where: { id: pool.id }, select: { isPlaceholder: true, idleSince: true } });
  const available = !!now?.isPlaceholder && !!now.idleSince;
  return {
    ok: true,
    usersCancelled: 0,
    otherUsersDeleted: 0,
    finished: true,
    note: available
      ? `The cancel of ${od.domain} is finished: its pool is available to new clients again.`
      : `The cancel of ${od.domain} had nothing left to finish.`,
  };
}

/**
 * A recycled pool our operator runs that a cancel emptied, but whose cancel did not
 * finish: our admin is not secured and the pool is not marked available yet (securing
 * failed, or the run stopped right after a removal was recorded). Such a pool is not
 * offered to new clients (poolEligibility.ts) until settleRemovedDomain finishes it:
 * Finish cancel (cancelling a removed domain again), a whole-order or project cancel,
 * a Retry of its hand-back task, or the domain-verify sweep (finishUnfinishedCancels).
 */
export async function poolCancelUnfinished(pool: AdminAccount): Promise<boolean> {
  if (!operatorOnSubdomain(pool) || (pool.isPlaceholder && pool.idleSince)) return false;
  const removed = await prisma.orderDomain.findFirst({
    where: { adminAccountId: pool.id, status: "cancelled", removedAt: { not: null } },
    select: { id: true },
  });
  return removed !== null && (await isPoolEmpty(pool.id));
}

/**
 * The removed domains among `domains` whose pool's cancel did not finish
 * (poolCancelUnfinished), one per pool.
 */
async function unfinishedRemovals<D extends { id: string; domain: string; status: string; removedAt: Date | null; adminAccountId: string | null }>(
  domains: D[],
): Promise<Array<{ od: D; pool: AdminAccount }>> {
  const out: Array<{ od: D; pool: AdminAccount }> = [];
  const seen = new Set<string>();
  for (const od of domains) {
    if (od.status !== "cancelled" || !od.removedAt || !od.adminAccountId || seen.has(od.adminAccountId)) continue;
    seen.add(od.adminAccountId);
    const pool = await prisma.adminAccount.findUnique({ where: { id: od.adminAccountId } });
    if (pool && (await poolCancelUnfinished(pool))) out.push({ od, pool });
  }
  return out;
}

/**
 * The domain-verify sweep (every few minutes): finish the cancels whose end did not
 * finish (poolCancelUnfinished) on active pools with no migration task working on them,
 * so a cancel that stopped (a lost lock, a restart) or whose securing failed heals by
 * itself. Only pools staff cancelled a client on are touched. Returns the pools made
 * available.
 */
export async function finishUnfinishedCancels(): Promise<number> {
  const pools = await prisma.adminAccount.findMany({
    where: {
      status: "active",
      placeholderDomain: { not: null },
      OR: [{ isPlaceholder: false }, { idleSince: null }],
      AND: [
        { orderDomains: { some: { status: "cancelled", removedAt: { not: null } } } },
        // a client still on the pool: nothing to finish
        { orderDomains: { none: { status: { not: "cancelled" }, removedAt: null } } },
        { clientDomains: { none: { removedAt: null } } },
      ],
    },
  });
  let finished = 0;
  for (const pool of pools) {
    try {
      if (!(await poolCancelUnfinished(pool)) || (await migrationInFlight(pool.id))) continue;
      const od = await prisma.orderDomain.findFirst({
        where: { adminAccountId: pool.id, status: "cancelled", removedAt: { not: null } },
        orderBy: { removedAt: "desc" },
        select: { id: true },
      });
      // a primary swap's own removal is finished by its task (Retry), as before (I5)
      if (!od || (await removedByPrimarySwap(od.id))) continue;
      const r = await settleRemovedDomain(od.id, { lockPool: true });
      if (!r.notIdle && !r.busy) finished++;
    } catch (e) {
      logger.warn({ err: e, adminAccountId: pool.id }, "finishing an unfinished cancel failed");
    }
  }
  return finished;
}

/** The id of the domain's queued, running or waiting migration task (a recycle or a hand-back), or null. */
async function openTaskOf(orderDomainId: string): Promise<string | null> {
  const task = await prisma.migrationTask.findFirst({
    where: { orderDomainId, status: { in: ["pending", "running", "waiting"] } },
    select: { id: true },
  });
  return task?.id ?? null;
}

/**
 * Google refused our operator before the cancel deleted anything (the client, a super
 * admin beside it after a partial cancel, deleted or demoted it). When an admin of the
 * client still works, the pool is handed to it (our operator, unusable anyway, is
 * deleted acting as that admin) and the cancel becomes a hand-back, which brings a fresh
 * operator of ours back first. Otherwise the plain error, with what to do. Under the
 * pool's lock.
 */
async function handBackThroughClientAdmin(
  od: DomainWithUsers,
  pool: AdminAccount,
  actor: ActorInfo,
  opts: CancelDomainOptions,
  refused: PoolAccessError,
) {
  // A recycle or another hand-back still working on the pool needs our operator in charge.
  if (await migrationInFlight(pool.id)) throw refused;
  const admins = await prisma.orderUser.findMany({
    where: {
      adminAccountId: pool.id,
      isWorkspaceAdmin: true,
      status: "active",
      orderDomain: { status: { notIn: ["cancelling", "cancelled"] }, removedAt: null },
      order: { status: { notIn: CLOSED_ORDER_STATUSES } },
    },
    select: { email: true },
    orderBy: { createdAt: "asc" },
  });
  const tried: string[] = [];
  const notHanded: string[] = [];
  for (const a of admins) {
    const email = a.email.trim().toLowerCase();
    if (isRunAsEmail(pool, email) || tried.includes(email)) continue;
    if (tried.length >= 3) break;
    tried.push(email);
    if (!(await probeAdminAccess(email, pool.customerId)).ok) continue;
    const handed = await handOverPool(pool, email);
    const now = await prisma.adminAccount.findUnique({ where: { id: pool.id } });
    if (!now) throw new NotFoundError("Admin account");
    // Queue the hand-back only once the pool runs through the client's admin: a refused
    // hand-over (the pool changed meanwhile, say) leaves our operator in charge.
    if (!handed.handedOver || !runsAsClientAdmin(now)) {
      notHanded.push(`${email}: ${handed.reason ?? "not handed over"}`);
      continue;
    }
    logger.info({ domain: od.domain, operator: pool.impersonationEmail, clientAdmin: email }, "our operator refused; cancel goes through the client's admin");
    return queueClientHandback(od, now, actor, opts);
  }
  if (tried.length === 0) throw refused;
  const why = notHanded.length > 0 ? ` The pool could not be handed to the client's admin either (${notHanded.join("; ")}).` : "";
  throw new PoolAccessError(
    refused.accessStatus,
    notHanded.length > 0
      ? `${refused.message}${why} Try the cancel again in a minute.`
      : `${refused.message} No admin of the client works either (tried ${tried.join(", ")}), so the cancel can't go through the client instead.`,
  );
}

/**
 * The domain's pool is gone (deleted after its users failed, say) or was never set:
 * there is no workspace the system could act in, so nothing is removed in Google. The
 * domain is marked cancelled, and its users that never got a working account are closed.
 */
async function cancelWithoutPool(od: DomainWithUsers, actor: ActorInfo) {
  const live = od.users.filter((u) => u.status === "active").map((u) => u.email);
  const note =
    `${od.domain} has no admin pool any more, so there was no workspace the system could act in: nothing was removed in Google, and the domain is marked cancelled.` +
    (live.length > 0 ? ` Users recorded as active there are left as they are: ${live.join(", ")}.` : "");
  await prisma.$transaction([
    prisma.orderDomain.update({ where: { id: od.id }, data: { status: "cancelled", verifyLastError: null } }),
    prisma.orderUser.updateMany({
      where: { orderDomainId: od.id, status: { in: ["pending", "failed"] } },
      data: { status: "deleted", deletedAt: new Date(), errorMessage: "Closed with its domain, which has no admin pool any more (nothing was removed in Google)." },
    }),
  ]);
  await writeAudit({
    eventType: "order_domain.cancelled",
    actorType: "staff",
    actorId: actor.actorId,
    actorEmail: actor.actorEmail,
    targetType: "order_domain",
    targetId: od.id,
    targetLabel: od.domain,
    severity: "warning",
    payload: { orderId: od.orderId, noPool: true, note },
  });
  await refreshOrderStatus(od.orderId);
  return { ok: true, usersCancelled: 0, otherUsersDeleted: 0, note };
}

/** Why Google refused the pool's run-as account, in words, and what restores it. */
function lostAccessError(domain: string, pool: AdminAccount, err: unknown): PoolAccessError | null {
  const { status, message } = classifyAccessError(err);
  if (!ACCESS_PROBLEMS.includes(status)) return null;
  const who = pool.impersonationEmail;
  const editPool = "set the pool's Impersonation email (Edit pool) to a super admin of this workspace the system can act through";
  const what: Record<string, [string, string]> = {
    admin_missing: [`Google no longer has ${who}, the account it works through (it was deleted or renamed)`, `In the Google Admin console create ${who} again as a super admin, or ${editPool}`],
    dwd_missing: [
      "this workspace no longer grants our service account API access (domain-wide delegation)",
      "In this workspace's Google Admin console (Security > Access and data control > API controls > Domain-wide delegation) add our service account's client ID with its scopes again",
    ],
    not_admin: [`${who}, the account it works through, is no longer a super admin`, `In the Google Admin console make ${who} a super admin again, or ${editPool}`],
    suspended: [`${who}, the account it works through, or the workspace is suspended`, `Restore it in the Google Admin console, or ${editPool}`],
  };
  const [cause, fix] = what[status] ?? [message, `Fix the pool's access, or ${editPool}`];
  return new PoolAccessError(
    status,
    `The system can no longer act in the workspace of ${domain}: ${cause} (Google: ${message}). Nothing was deleted. ${fix}, then cancel again.`,
  );
}

/**
 * Queue a client_handback task for a domain of a recycled pool the client holds. It
 * reads nothing from Google: the task finds out whether the client's admin still works.
 */
async function queueClientHandback(
  od: DomainWithUsers,
  pool: AdminAccount,
  actor: ActorInfo,
  opts: CancelDomainOptions,
) {
  const runId =
    opts.migrationRunId ??
    (await createMigrationRun({
      label: `Cancel ${od.domain}`,
      kind: "client_handback",
      projectName: pool.projectName,
      actorId: actor.actorId,
      actorEmail: actor.actorEmail,
    })).id;
  const task = await enqueueMigrationTask({
    migrationRunId: runId,
    adminAccountId: pool.id,
    orderDomainId: od.id,
    clientDomain: od.domain,
    targetSubdomain: recycledSubdomain(pool),
    kind: "client_handback",
  });
  await prisma.orderDomain.update({
    where: { id: od.id },
    data: { status: "cancelling", verifyLastError: null },
  });
  await recordPoolEvent({
    adminAccountId: pool.id,
    eventType: "migration_enqueued",
    clientLabel: od.domain,
    detail: `Cancel queued (migration task ${task.id.slice(0, 8)}): our admin is brought back first, acting as the client's admin ${pool.impersonationEmail}; then the client's users and ${od.domain} are removed.`,
  });
  await refreshOrderStatus(od.orderId);
  logger.info({ domain: od.domain, taskId: task.id }, "cancel on a client-held pool → hand-back enqueued");
  return {
    ok: true,
    deferred: true,
    migrationTaskId: task.id,
    usersCancelled: 0,
    otherUsersDeleted: 0,
    errors: [] as string[],
  };
}

/**
 * The cancel through the account the pool runs through: our operator, the client's admin
 * of a client's own workspace (a secondary domain the client does not keep), or a legacy
 * pool's admin.
 */
async function cancelDomainNow(
  od: DomainWithUsers,
  admin: AdminAccount,
  actor: ActorInfo,
  opts: CancelDomainOptions,
) {
  // Pick the path before deleting anything: Google never removes the workspace's primary
  // domain. This is also the first call through the pool's admin: when Google refuses
  // that account, say so plainly (nothing is deleted).
  let isPrimary: boolean;
  try {
    isPrimary = await isDomainPrimaryStrict(admin, od.domain);
  } catch (e) {
    throw lostAccessError(od.domain, admin, e) ?? e;
  }
  if (isPrimary) {
    if (isLegacyPool(admin)) {
      throw new ConflictError(
        `${od.domain} is the primary domain of an old-style pool (added before pools were recycled). Old pools stay as they are, so the system does not recycle this workspace: nothing was changed. If this client has to go, remove it in the workspace's Google Admin console by hand.`,
      );
    }
    const kept = await keptLiveDomains(admin.id, od, opts.alsoCancelling);
    if (kept.length > 0) throw new ConflictError(keepsOtherDomains(od.domain, kept));
    // A recycled pool our admin runs whose client made its domain primary: the client
    // leaves it, so the pool is recycled (its sub-domain made primary again).
    return queuePoolRecycle(od, admin, actor, opts);
  }

  // On a recycled pool or a client's own workspace the domain is marked as being
  // cancelled before anything is deleted: no placement creates its users and no
  // hand-over picks its admin from now on, even if this run loses the pool's lock.
  if (!isLegacyPool(admin) && od.status !== "cancelling") {
    await assertPoolLockHeld(admin.id);
    await prisma.orderDomain.update({ where: { id: od.id }, data: { status: "cancelling" } });
  }

  // 1. Remove the client's users: the ones we created (license, admin role, account),
  //    then any the client created on this domain themselves. (On a recycled pool or a
  //    client's own workspace this runs under the pool's lock; a lost lock stops it
  //    before its next change.)
  const activeUsers = od.users.filter((u) => u.status !== "deleted" && !isRunAsEmail(admin, u.email));
  for (const u of activeUsers) {
    await assertPoolLockHeld(admin.id);
    await deleteOrderUser(u, admin, actor).catch((e) => {
      if (e instanceof LockLostError) throw e;
      logger.warn({ err: e, userId: u.id }, "user cancel failed during domain cancel");
    });
  }
  await assertPoolLockHeld(admin.id);
  const purge = await purgeDomainUsers(admin, od.domain);

  // 2. A secondary domain: remove it now.
  await assertPoolLockHeld(admin.id);
  const removal = await finalizeClientDomainRemoval(od.id, { actor });
  if (!removal.removed) {
    throw new ConflictError(
      removal.usersSettling
        ? `The users on ${od.domain} were removed, but Google has not finished deleting them yet (this takes a few minutes), so it did not remove the domain. Cancel ${od.domain} again in a few minutes.`
        : `The users on ${od.domain} were removed, but Google did not remove the domain: ${removal.error}. Fix that in the Google Admin console, then cancel the domain again.`,
    );
  }
  // Removed, but the pool is kept off the market: securing our admin failed.
  if (removal.notIdle) throw new PoolNotAvailableError(removal.notIdle);
  return { ok: true, usersCancelled: activeUsers.length, otherUsersDeleted: purge.deleted.length };
}

/**
 * Step "remove_users" of a client_handback task, run once our admin is in charge of
 * the pool again: delete the domain's order users (the client's admin included) and
 * any other user on the domain, acting as our admin. errors lists what is still left.
 */
export async function removeDomainUsersForCancel(
  orderDomainId: string,
  actor: ActorInfo = {},
): Promise<{ usersDeleted: number; otherUsersDeleted: number; errors: string[] }> {
  const od = await prisma.orderDomain.findUnique({
    where: { id: orderDomainId },
    include: { adminAccount: true, users: true },
  });
  if (!od || !od.adminAccount) {
    return { usersDeleted: 0, otherUsersDeleted: 0, errors: ["order domain or its pool not found"] };
  }
  if (od.removedAt) return { usersDeleted: 0, otherUsersDeleted: 0, errors: [] };
  const pool = od.adminAccount;
  if (!operatorOnSubdomain(pool)) {
    return {
      usersDeleted: 0,
      otherUsersDeleted: 0,
      errors: [`our admin does not run this pool yet (it runs through ${pool.impersonationEmail})`],
    };
  }

  const live = od.users.filter((u) => u.status !== "deleted" && !isRunAsEmail(pool, u.email));
  for (const u of live) {
    await deleteOrderUser(u, pool, actor).catch((e) =>
      logger.warn({ err: e, userId: u.id }, "user delete failed during hand-back"),
    );
  }
  const purge = await purgeDomainUsers(pool, od.domain);

  // An account Google refused to delete while it was still an admin (one the client
  // promoted, say) is gone after the purge: settle its record too.
  const left = await prisma.orderUser.findMany({ where: { orderDomainId, status: { not: "deleted" } } });
  for (const u of left) {
    if (isRunAsEmail(pool, u.email)) continue;
    await deleteOrderUser(u, pool, actor).catch((e) =>
      logger.warn({ err: e, userId: u.id }, "user delete retry failed during hand-back"),
    );
  }

  const still = await prisma.orderUser.findMany({
    where: { orderDomainId, status: { not: "deleted" } },
    select: { email: true, errorMessage: true },
  });
  const recorded = new Set(od.users.map((u) => u.email.toLowerCase()));
  return {
    usersDeleted: live.length - still.length,
    otherUsersDeleted: purge.deleted.filter((e) => !recorded.has(e.toLowerCase())).length,
    errors: [...still.map((u) => `${u.email}: ${u.errorMessage ?? "not deleted"}`), ...purge.errors],
  };
}

/**
 * Delete the (now secondary, user-less) client domain from the workspace and finalize
 * the cancellation: mark cancelled, audit, drop the verification TXT, and return the pool
 * to the available pool if it emptied out. Called directly for secondary domains, and
 * by the migration runner after a successful primary swap, hand-back or pool recycle.
 *
 * Returns removed=false (and leaves the domain in `cancelling`) when Google refuses the
 * removal, so the pool is never reported free while the domain is still in it.
 * `notIdle` / `busy`: the domain is gone, but what follows is not finished yet (see
 * settleRemovedDomain, which `opts` is passed to).
 */
export async function finalizeClientDomainRemoval(
  orderDomainId: string,
  opts: SettleOptions = {},
): Promise<{ removed: boolean; error?: string; usersSettling?: boolean } & SettleResult> {
  const od = await prisma.orderDomain.findUnique({
    where: { id: orderDomainId },
    include: { adminAccount: true },
  });
  if (!od || !od.adminAccount) return { removed: false, error: "order domain or its pool not found" };
  const admin = od.adminAccount;
  // Idempotent on the actual removal, not on the status. A run that stopped after the
  // removal was recorded (a crash, a database error) still finishes what follows it. The
  // removal is recorded together with the 'cancelled' status, so a removed domain with
  // another status was touched again after its removal (a provisioning run of an older
  // build could add it back to Google): then Google is asked whether it still has it.
  if (od.removedAt) {
    const back = od.status !== "cancelled" && (await domainStillInGoogle(admin, od.domain));
    if (!back) {
      if (od.status !== "cancelled") {
        await prisma.orderDomain.updateMany({ where: { id: od.id, removedAt: { not: null } }, data: { status: "cancelled" } });
      }
      return { removed: true, ...(await settleRemovedDomain(od.id, opts)) };
    }
    // in Google again: removed once more below
    await prisma.orderDomain.update({ where: { id: od.id }, data: { removedAt: null } });
    logger.warn({ domain: od.domain }, "a cancelled domain was in Google again; removing it once more");
  }

  // Google removes a domain only once nothing uses it: sweep leftover users and the
  // operator's old alias first (normally a no-op right after the domain cancel).
  const purge = await purgeDomainUsers(admin, od.domain);

  try {
    await callGoogleApi(admin.impersonationEmail, async ({ directory }) => {
      await directory.domains.delete({
        customer: admin.customerId ?? "my_customer",
        domainName: od.domain,
      });
    });
  } catch (err) {
    if (googleStatus(err) !== 404) {
      const error = [(err as Error).message ?? "domain delete failed", ...purge.errors].join("; ");
      // Right after a domain's users are deleted, Google still counts them for a few
      // minutes and refuses the removal ("A user still exists in the domain to be
      // deleted"), although the purge found none left. That passes by itself.
      const usersSettling = purge.errors.length === 0 && USERS_STILL_COUNTED.test((err as Error).message ?? "");
      logger.warn({ err, domain: od.domain }, "domain delete from admin failed");
      await prisma.orderDomain.update({
        where: { id: od.id },
        data: { status: "cancelling", verifyLastError: `remove domain: ${error}`.slice(0, 500) },
      });
      await recordPoolEvent({
        adminAccountId: od.adminAccountId!,
        eventType: "domain_remove_failed",
        clientLabel: od.domain,
        detail: error.slice(0, 300),
      });
      await refreshOrderStatus(od.orderId);
      return { removed: false, error, ...(usersSettling ? { usersSettling: true } : {}) };
    }
  }

  await prisma.orderDomain.update({
    where: { id: od.id },
    data: { status: "cancelled", removedAt: new Date(), verifyLastError: null },
  });

  await writeAudit({
    eventType: "order_domain.cancelled",
    actorType: "system",
    targetType: "order_domain",
    targetId: od.id,
    targetLabel: od.domain,
    adminAccountId: od.adminAccountId,
    payload: { orderId: od.orderId },
  });

  await recordPoolEvent({
    adminAccountId: od.adminAccountId!,
    eventType: "domain_cancelled",
    clientLabel: od.domain,
    detail: "Domain removed from the pool.",
  });

  return { removed: true, ...(await settleRemovedDomain(od.id, opts)) };
}

/**
 * Does Google still have `domain` in the pool's workspace? Read acting as the pool's
 * run-as account. A read Google did not answer counts as yes (the removal is tried again).
 */
async function domainStillInGoogle(admin: AdminAccount, domain: string): Promise<boolean> {
  try {
    await callGoogleApi(admin.impersonationEmail, ({ directory }) =>
      directory.domains.get({ customer: admin.customerId ?? "my_customer", domainName: domain }),
    );
    return true;
  } catch (e) {
    return googleStatus(e) !== 404;
  }
}

export interface SettleOptions {
  /**
   * false: leave our operator as it is (primary-swap tasks keep their behaviour from
   * before). Left out: false for a domain a primary swap removed, else true.
   */
  secureOperator?: boolean;
  /**
   * Take the pool's lock for the part that secures our operator and marks the pool
   * available (a hand-back task; two of one pool can finish at once). A caller that
   * already holds it (the inline cancel) leaves this off.
   */
  lockPool?: boolean;
  /** who cancelled the domain (audited when its order closes; see refreshOrderStatus) */
  actor?: ActorInfo;
  /**
   * false: leave the pool's stored user and seat counts to the caller (a pool recycle
   * reads them itself at its end). Left out: read them from Google when this call made a
   * recycled pool available (refreshCountsOfFreedPool).
   */
  refreshCounts?: boolean;
}

/** notIdle: why the pool is not marked available yet. busy: another job holds the pool's lock. */
export type SettleResult = { notIdle?: string; busy?: boolean };

/**
 * What follows a client domain's removal, safe to run again: drop the domain's
 * verification TXT; on a recycled pool that emptied out, clear the sub-domain of every
 * account but our operator, then secure our operator (no other super admin, a password
 * and recovery details only the system knows; poolSecure.service.ts) before the pool is
 * marked available; then the order's status. Does nothing until the removal is
 * recorded (removedAt). Re-run by a retried task, and by a cancel pressed again on a
 * domain whose removal is recorded.
 */
export async function settleRemovedDomain(orderDomainId: string, opts: SettleOptions = {}): Promise<SettleResult> {
  const od = await prisma.orderDomain.findUnique({
    where: { id: orderDomainId },
    select: { id: true, domain: true, orderId: true, adminAccountId: true, removedAt: true, verificationToken: true, dnsAccountId: true },
  });
  if (!od?.removedAt || !od.adminAccountId) return {};
  const poolId = od.adminAccountId;
  const before = await prisma.adminAccount.findUnique({ where: { id: poolId }, select: { isPlaceholder: true, idleSince: true } });
  const wasAvailable = !!before?.isPlaceholder && !!before.idleSince;
  // only this domain's own record, through its DNS account (found again when unset, or
  // when the found one was turned off); a DNS failure never holds the cancel up
  if (od.verificationToken) {
    const token = od.verificationToken;
    await dnsAccountForDomain(od)
      .then((accountId) => removeGoogleVerificationTxt(od.domain, { token, accountId }))
      .catch((e) => logger.warn({ err: (e as Error)?.message ?? String(e), domain: od.domain }, "verification TXT removal failed"));
  }
  // A primary swap's end keeps its behaviour from before, also when it is finished again.
  const secureOperator = opts.secureOperator ?? !(await removedByPrimarySwap(od.id));

  const tail = async (): Promise<string | undefined> => {
    const pool = await prisma.adminAccount.findUnique({ where: { id: poolId } });
    // When the pool is empty, the permanent sub-domain must hold nothing but our
    // operator, so no user a previous client created there is handed to the next client.
    if (pool?.placeholderDomain && operatorOnSubdomain(pool) && (await isPoolEmpty(pool.id))) {
      await assertPoolLockHeld(pool.id);
      const sub = await purgeDomainUsers(pool, pool.placeholderDomain);
      if (sub.errors.length > 0) {
        logger.warn({ errors: sub.errors, adminAccountId: pool.id }, "sub-domain cleanup incomplete");
      }
      // not yet available (idle): our admin is secured first
      if (secureOperator && !(pool.isPlaceholder && pool.idleSince)) {
        await assertPoolLockHeld(pool.id);
        const secured = await secureIdleOperator(pool);
        if (!secured.ok) {
          const notIdle = `${od.domain} was removed, but the pool is not offered to new clients yet: ${secured.error}. ${secured.remedy}`;
          await recordPoolEventOnce({
            adminAccountId: pool.id,
            eventType: "operator_secure_failed",
            clientLabel: od.domain,
            adminEmail: pool.impersonationEmail,
            detail: notIdle.slice(0, 1000),
          });
          return notIdle;
        }
      }
    }
    await markPoolIdleIfEmpty(poolId);
    return undefined;
  };

  let notIdle: string | undefined;
  if (opts.lockPool) {
    const locked = await withPoolLock(poolId, tail);
    if (!locked.acquired) return { busy: true };
    notIdle = locked.value;
  } else {
    notIdle = await tail();
  }
  await refreshOrderStatus(od.orderId, { actor: opts.actor });
  if (!notIdle && !wasAvailable && opts.refreshCounts !== false) await refreshCountsOfFreedPool(poolId);
  return notIdle ? { notIdle } : {};
}

/**
 * A recycled pool a cancel just made available: read its users, domains and seats from
 * Google now (the pool audit and the license sync), best effort. The stored counts can
 * date from a scheduled sync that ran while the cancel was deleting users; until the
 * next one, the pool would not be offered to a new client ("not empty: N user(s) in
 * Google that no order records"). Old pools (no sub-domain of ours) are left alone.
 */
async function refreshCountsOfFreedPool(poolId: string): Promise<void> {
  const pool = await prisma.adminAccount.findUnique({
    where: { id: poolId },
    select: { placeholderDomain: true, isPlaceholder: true, idleSince: true },
  });
  if (!pool?.placeholderDomain || !(pool.isPlaceholder && pool.idleSince)) return;
  await auditPool(poolId).catch((e) => logger.warn({ err: e, adminAccountId: poolId }, "audit after a cancel failed"));
  await syncAdminLicense(poolId).catch((e) => logger.warn({ err: e, adminAccountId: poolId }, "license sync after a cancel failed"));
}

/** True when the domain's newest migration task is a primary swap (its removal is that task's last step). */
async function removedByPrimarySwap(orderDomainId: string): Promise<boolean> {
  const task = await prisma.migrationTask.findFirst({
    where: { orderDomainId },
    orderBy: { createdAt: "desc" },
    select: { steps: true },
  });
  return task !== null && taskKindOf(task.steps) === "primary_swap";
}

/** A domain already being cancelled by a queued task (a hand-back or a primary swap). */
async function cancelAlreadyQueued(od: { id: string; status: string }): Promise<boolean> {
  if (od.status !== "cancelling") return false;
  const task = await prisma.migrationTask.findFirst({
    where: { orderDomainId: od.id, status: { in: ["pending", "running", "waiting"] } },
    select: { id: true },
  });
  return task !== null;
}

/** "a.test: reason. b.test: reason." for a ConflictError listing what could not be cancelled. */
function describeFailures(failures: Array<{ domain: string; error: string }>): string {
  return failures.map((f) => `${f.domain}: ${f.error.replace(/\.?\s*$/, "")}.`).join(" ");
}

/** The pools of these domains (a request that cancelled a domain there reports that pool once). */
const poolsOf = (domains: Array<{ adminAccount: AdminAccount | null }>) =>
  new Set(domains.flatMap((d) => (d.adminAccount ? [d.adminAccount.id] : [])));

/**
 * A domain a whole-order or project cancel could not cancel; `legacy`: its pool is a legacy
 * pool; `busy`: refused only because another job held its pool (POOL_BUSY).
 */
type CancelFailure = { domain: string; error: string; legacy: boolean; busy: boolean };

type DomainToCancel = { id: string; orderId: string; domain: string; status: string; adminAccount: AdminAccount | null };

/**
 * One domain of a whole-order or project cancel (cancelOrderDomain), counted into `tally`.
 * A domain whose removal Google carried out counts as cancelled even when what follows
 * it did not finish (a recycled pool not offered yet: its reason goes to notAvailable).
 */
async function cancelOneOfMany(
  od: DomainToCancel,
  actor: ActorInfo,
  opts: { migrationRunId?: string; lockDeadline: number; alsoCancelling: ReadonlySet<string> },
  tally: { removed: number; queued: number; failures: CancelFailure[]; notAvailable: string[]; notes: string[] },
): Promise<void> {
  try {
    const r = (await cancelOrderDomain(od.id, actor, opts)) as { deferred?: boolean; note?: string };
    if (r.deferred) tally.queued++;
    else tally.removed++;
    if (r.note) tally.notes.push(r.note);
  } catch (e) {
    if (e instanceof PoolNotAvailableError) {
      tally.removed++;
      tally.notAvailable.push(e.message);
      return;
    }
    const message = (e as Error)?.message ?? "unknown error";
    // Google removed the domain, then the run stopped (it lost the pool's lock, say)
    // before the pool was secured and marked available: the domain is cancelled.
    const now = await prisma.orderDomain.findUnique({ where: { id: od.id }, select: { status: true, removedAt: true } });
    if (now?.status === "cancelled") {
      tally.removed++;
      // what follows the removal (the order's status included) did not run
      await refreshOrderStatus(od.orderId, { actor });
      if (now.removedAt && od.adminAccount && isRecycledPool(od.adminAccount)) {
        tally.notAvailable.push(
          `${od.domain} was removed, but making its pool available again did not finish (${message.replace(/\.?\s*$/, "")}). Press Finish cancel on ${od.domain} to finish it; until then the pool is not offered to new clients.`,
        );
      }
      return;
    }
    logger.warn({ err: e, domainId: od.id }, "domain cancel failed during a whole-order or project cancel");
    tally.failures.push({
      domain: od.domain,
      error: message,
      legacy: !!od.adminAccount && isLegacyPool(od.adminAccount),
      busy: e instanceof ConflictError && message === POOL_BUSY,
    });
  }
}

/**
 * Finish the cancels among `domains` (already cancelled) whose end did not finish
 * (poolCancelUnfinished), sharing the request's lock wait; what is still not offered
 * goes to notAvailable. Returns how many were looked at.
 */
async function finishRemovals(
  domains: Array<{ id: string; domain: string; status: string; removedAt: Date | null; adminAccountId: string | null }>,
  lockDeadline: number,
  notAvailable: string[],
  skipPools: Set<string> = new Set(),
): Promise<number> {
  const todo = await unfinishedRemovals(domains.filter((d) => !d.adminAccountId || !skipPools.has(d.adminAccountId)));
  for (const { od, pool } of todo) {
    try {
      await finishRemovedDomain(od, pool, lockDeadline);
    } catch (e) {
      const message = (e as Error)?.message ?? "unknown error";
      notAvailable.push(
        e instanceof PoolNotAvailableError
          ? message
          : `${od.domain} was removed, but making its pool available again did not finish (${message.replace(/\.?\s*$/, "")}). Press Finish cancel on ${od.domain} to finish it; until then the pool is not offered to new clients.`,
      );
    }
  }
  return todo.length;
}

/**
 * Cancel a full order — every domain + every user. A cancel that already removed a
 * domain of a recycled pool but did not finish (the pool not offered yet) is finished
 * too, also when the order is cancelled already.
 *
 * Legacy pools keep their behaviour from before (I5): the order is marked cancelled even
 * when Google refused a domain; such domains are reported (notCancelled, and audited).
 * Otherwise (a domain of a recycled pool, or without a pool, could not be cancelled) the
 * order is marked cancelled only when every domain was cancelled or queued; nothing is
 * marked (a suspended order stays suspended), and the error names each domain that could
 * not be cancelled, with why and what to do. Cancelling again skips what is already done.
 * Busy pools share one wait (REQUEST_LOCK_BUDGET_MS), so the answer comes well within the
 * dashboard's timeout.
 */
export async function cancelOrder(orderId: string, actor: ActorInfo = {}) {
  const order = await prisma.order.findUnique({
    where: { id: orderId },
    include: { domains: { include: { adminAccount: true } } },
  });
  if (!order) throw new NotFoundError("Order");
  const lockDeadline = Date.now() + REQUEST_LOCK_BUDGET_MS;
  const cancelledBefore = order.domains.filter((d) => d.status === "cancelled");
  const open = order.domains.filter((d) => d.status !== "cancelled");

  if (order.status === "cancelled") {
    // Nothing to cancel any more; a cancel that did not finish is finished now.
    const notAvailable: string[] = [];
    const finished = await finishRemovals(cancelledBefore, lockDeadline, notAvailable);
    if (finished === 0) throw new ConflictError("Order already cancelled");
    return {
      ok: true,
      domainsCancelled: 0,
      removedNow: 0,
      queued: 0,
      finished,
      ...(notAvailable.length > 0 ? { poolsNotAvailable: notAvailable } : {}),
    };
  }

  const tally = { removed: 0, queued: 0, failures: [] as CancelFailure[], notAvailable: [] as string[], notes: [] as string[] };
  // every domain of the order goes: a client's own workspace whose domains all go is recycled
  const alsoCancelling = new Set(open.map((d) => d.id));
  // this cancel journals the order's end itself (order.cancelled, or order.cancel_incomplete)
  await whileClosingOrder(orderId, async () => {
    for (const od of open) {
      if (await cancelAlreadyQueued(od)) {
        tally.queued++;
        continue;
      }
      await cancelOneOfMany(od, actor, { lockDeadline, alsoCancelling }, tally);
    }
    await finishRemovals(cancelledBefore, lockDeadline, tally.notAvailable, poolsOf(open));
  });
  const { removed, queued, failures, notAvailable, notes } = tally;
  const poolNote = notAvailable.length > 0 ? ` ${notAvailable.join(" ")}` : "";

  if (failures.some((f) => !f.legacy)) {
    // The order keeps its status (a billing state included): refreshOrderStatus only
    // reflects the domains cancelled or queued meanwhile.
    await refreshOrderStatus(orderId, { actor });
    await writeAudit({
      eventType: "order.cancel_incomplete",
      actorType: "staff",
      actorId: actor.actorId,
      actorEmail: actor.actorEmail,
      targetType: "order",
      targetId: orderId,
      targetLabel: order.orderNumber,
      severity: "warning",
      payload: { removed, queued, failures, notAvailable },
    });
    const now = await prisma.order.findUnique({ where: { id: orderId }, select: { status: true } });
    const head =
      now?.status === "cancelled"
        ? `${failures.length} of ${open.length} domain(s) could not be cancelled; the order shows as cancelled because every one of its domains is cancelled by now.`
        : `${failures.length} of ${open.length} domain(s) could not be cancelled, so the order is not marked cancelled.`;
    throw new CancelIncompleteError(
      `${head} ${describeFailures(failures)}` +
        (removed + queued > 0 ? ` The other ${removed + queued} domain(s) were cancelled or queued.` : "") +
        " Once that is dealt with, cancel the order again: what is already cancelled or queued is skipped." +
        poolNote,
      failures.every((f) => f.busy),
    );
  }

  // Every domain is cancelled or queued, or what failed is on a legacy pool, which never
  // blocked the order's cancel: the order is cancelled.
  await prisma.order.update({
    where: { id: orderId },
    data: { status: "cancelled" },
  });

  const notCancelled = failures.map(({ domain, error }) => ({ domain, error }));
  await writeAudit({
    eventType: "order.cancelled",
    actorType: "staff",
    actorId: actor.actorId,
    actorEmail: actor.actorEmail,
    targetType: "order",
    targetId: orderId,
    targetLabel: order.orderNumber,
    ...(notCancelled.length > 0 ? { severity: "warning" as const } : {}),
    payload: {
      domainsCancelled: open.length,
      removedNow: removed,
      queued,
      ...(notCancelled.length > 0 ? { notCancelled } : {}),
      ...(notAvailable.length > 0 ? { poolsNotAvailable: notAvailable } : {}),
    },
  });

  // The order is cancelled. A domain Google did not remove (legacy pools) and a pool kept
  // off the market (securing our admin failed) are passed on, saying why and what to do.
  return {
    ok: true,
    domainsCancelled: open.length,
    removedNow: removed,
    queued,
    ...(notCancelled.length > 0 ? { notCancelled } : {}),
    ...(notAvailable.length > 0 ? { poolsNotAvailable: notAvailable } : {}),
    ...(notes.length > 0 ? { notes } : {}),
  };
}

/**
 * Cancel a whole project — every live order domain across every admin pool in the
 * project. Each domain runs through cancelOrderDomain (super-admin demoted, users +
 * domain deleted, pool idle-marked). Used when a client cancels their entire project.
 * On a recycled pool a 'failed' domain is cancelled too (it is in the workspace, and so
 * may be users of the client), and a cancel there that did not finish is finished. Legacy
 * pools keep their behaviour from before (I5): a 'failed' domain is skipped, and a domain
 * Google refused does not fail the request (it is reported in notCancelled).
 */
export async function cancelProjectByName(projectName: string, actor: ActorInfo = {}) {
  // A project chosen on New Order is cancelled through its orders (the dashboard sends each
  // order's own cancel, see bulkCancel.service.ts), never through pools tagged with its name.
  const project = await prisma.project.findUnique({ where: { name: projectName }, select: { id: true } });
  if (project) {
    const open = await prisma.order.count({ where: { projectId: project.id, status: { notIn: CLOSED_ORDER_STATUSES } } });
    if (open > 0) {
      throw new ConflictError(
        `Project "${projectName}" has ${open} open order(s) placed on New Order. Cancel project on its page cancels those orders one by one; nothing was changed.`,
      );
    }
  }
  const pools = await prisma.adminAccount.findMany({
    where: { projectName },
    select: { id: true },
  });
  const poolIds = pools.map((p) => p.id);
  if (poolIds.length === 0) throw new NotFoundError(`Project "${projectName}"`);

  // A project is one client's batch of pools. If its pools hold more than one
  // client's orders (for example after a mis-assigned order), cancelling the whole
  // project would delete the other clients too, so refuse and name them.
  const live = await prisma.orderDomain.findMany({
    where: { adminAccountId: { in: poolIds }, ...LIVE_ORDER_DOMAIN },
    select: { order: { select: { clientId: true, client: { select: { fullName: true, email: true } } } } },
  });
  const clients = new Map(live.map((d) => [d.order.clientId, d.order.client]));
  if (clients.size > 1) {
    const names = [...clients.values()].map((c) => `${c.fullName} (${c.email})`).join(", ");
    throw new ConflictError(
      `The pools of project "${projectName}" hold orders of ${clients.size} different clients: ${names}. Cancel those orders one by one instead.`,
    );
  }

  const liveDomains = await prisma.orderDomain.findMany({
    where: { adminAccountId: { in: poolIds }, ...LIVE_ORDER_DOMAIN },
    select: { id: true, orderId: true, domain: true, status: true, adminAccount: true },
  });
  const domains = liveDomains.filter((d) => !(d.status === "failed" && d.adminAccount && isLegacyPool(d.adminAccount)));
  const removedBefore = await prisma.orderDomain.findMany({
    where: { adminAccountId: { in: poolIds }, status: "cancelled", removedAt: { not: null } },
    select: { id: true, domain: true, status: true, removedAt: true, adminAccountId: true },
    orderBy: { removedAt: "desc" },
  });
  const lockDeadline = Date.now() + REQUEST_LOCK_BUDGET_MS;
  // every live domain of the project goes: a client's own workspace whose domains all go is recycled
  const alsoCancelling = new Set(domains.map((d) => d.id));

  // One migration run groups every recycle and hand-back in this project, so the
  // operator can watch the whole batch (per-pool step status) in one place.
  const run = await createMigrationRun({
    label: `Cancel project: ${projectName}`,
    projectName,
    actorId: actor.actorId,
    actorEmail: actor.actorEmail,
  });

  let alreadyQueued = 0;
  const tally = { removed: 0, queued: 0, failures: [] as CancelFailure[], notAvailable: [] as string[], notes: [] as string[] };
  for (const d of domains) {
    if (await cancelAlreadyQueued(d)) {
      alreadyQueued++;
      continue;
    }
    await cancelOneOfMany(d, actor, { migrationRunId: run.id, lockDeadline, alsoCancelling }, tally);
  }
  await finishRemovals(removedBefore, lockDeadline, tally.notAvailable, poolsOf(domains));
  const { removed: cancelled, queued, failures, notAvailable, notes } = tally;

  // If nothing was queued, drop the empty run so it doesn't linger.
  if (queued === 0) {
    await prisma.migrationRun.delete({ where: { id: run.id } }).catch(() => {});
  }

  await writeAudit({
    eventType: "project.cancelled",
    actorType: "staff",
    actorId: actor.actorId,
    actorEmail: actor.actorEmail,
    targetType: "project",
    targetLabel: projectName,
    payload: {
      poolsInProject: poolIds.length,
      domainsCancelled: cancelled,
      migrationsQueued: queued,
      alreadyQueued,
      failures,
      notAvailable,
    },
    severity: failures.length > 0 || notAvailable.length > 0 ? "warning" : "info",
  });

  const poolNote = notAvailable.length > 0 ? ` ${notAvailable.join(" ")}` : "";
  if (failures.some((f) => !f.legacy)) {
    throw new ConflictError(
      `${failures.length} of ${domains.length} domain(s) of project "${projectName}" could not be cancelled. ${describeFailures(failures)}` +
        (cancelled + queued + alreadyQueued > 0 ? ` The other ${cancelled + queued + alreadyQueued} domain(s) were cancelled or queued.` : "") +
        " Once that is dealt with, cancel the project again: what is already cancelled or queued is skipped." +
        poolNote,
    );
  }

  const notCancelled = failures.map(({ domain, error }) => ({ domain, error }));
  return {
    ok: true,
    poolsInProject: poolIds.length,
    domainsCancelled: cancelled,
    migrationsQueued: queued,
    migrationRunId: queued > 0 ? run.id : null,
    ...(notCancelled.length > 0 ? { notCancelled } : {}),
    ...(notAvailable.length > 0 ? { poolsNotAvailable: notAvailable } : {}),
    ...(notes.length > 0 ? { notes } : {}),
  };
}
