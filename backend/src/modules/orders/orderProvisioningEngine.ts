import { AsyncLocalStorage } from "node:async_hooks";
import type { AdminAccount, OrderStatus, OrderUser, Prisma } from "@prisma/client";
import { prisma } from "../../lib/database.js";
import { callGoogleApi, skuFor } from "../../lib/googleApiClient.js";
import { ConflictError, NotFoundError } from "../../lib/errors.js";
import { generateTemporaryPassword } from "../../lib/passwords.js";
import { logger } from "../../lib/logger.js";
import { LockLostError } from "../../lib/redisLock.js";
import { writeAudit } from "../audit/audit.service.js";
import { recordPoolEvent, recordPoolEventOnce } from "../admins/poolEvent.service.js";
import { reclaimPoolForOrder } from "../admins/adminRotation.service.js";
import {
  HANDOVER_WAIT_EVENTS,
  POOL_LOCK_WAIT_MS,
  assertPoolLockHeld,
  getUserOrNull,
  handOverPool,
  holdsPoolLock,
  listWorkspaceAccounts,
  migrationInFlight,
  migrationInFlightTask,
  probeAdminAccess,
  recordOperatorGoogleId,
  removeLeftoverOperator,
  removeLeftoverOperatorLocked,
  withPoolLock,
  type AccessProbe,
  type InFlightTask,
} from "../admins/poolHandover.service.js";
import { provisionQueue } from "../../lib/queues.js";
import { taskKindOf } from "../migrations/migrationKinds.js";
import { generateVerificationToken, publishVerificationTxt } from "./domainVerify.service.js";
import {
  ACCESS_PROBLEMS,
  MIN_RECYCLED_POOL_SEATS,
  classifyAccessError,
  googleStatus,
  isDeletedOperatorEntry,
  isRecycledPool,
  isRunAsEmail,
  operatorOnSubdomain,
  ourOperatorEmail,
  runsAsClientAdmin,
} from "../admins/poolOperator.js";

/** Order statuses nothing here changes any more: a cancel that finishes later must not undo them. */
export const CLOSED_ORDER_STATUSES: OrderStatus[] = ["cancelled", "deleted"];

/**
 * Billing states: only billing (a payment, a reactivation, staff) lifts them. Setting up
 * or cancelling domains never rewrites them, except that an order whose every domain is
 * cancelled is cancelled. The sweeps place no users for such an order on their own.
 */
export const BILLING_HOLD_STATUSES: OrderStatus[] = ["suspended", "pending_delete", "expired"];

export async function enqueueOrderProvisioning(orderId: string, initiatedBy?: string, initiatedByEmail?: string) {
  const order = await prisma.order.findUnique({
    where: { id: orderId },
    select: { id: true, orderNumber: true, status: true },
  });
  if (!order) throw new NotFoundError("Order");
  if (CLOSED_ORDER_STATUSES.includes(order.status)) {
    throw new ConflictError(`Order ${order.orderNumber} is ${order.status}, so there is nothing to set up.`);
  }

  // A suspended (unpaid) order keeps its billing state while its users are set up.
  await prisma.order.updateMany({
    where: { id: orderId, status: { notIn: [...CLOSED_ORDER_STATUSES, ...BILLING_HOLD_STATUSES] } },
    data: { status: "provisioning" },
  });

  const job = await prisma.provisioningJob.create({
    data: {
      jobType: "provision",
      status: "pending",
      initiatedBy: initiatedBy ?? null,
      payload: { orderId, kind: "order" },
    },
  });

  await provisionQueue.add(
    "order-provision",
    { jobId: job.id, orderId },
    { attempts: 1, removeOnComplete: 1000, removeOnFail: 5000 },
  );

  await writeAudit({
    eventType: "order.provision.queued",
    actorType: "staff",
    actorId: initiatedBy,
    actorEmail: initiatedByEmail,
    targetType: "order",
    targetId: orderId,
    targetLabel: order.orderNumber,
    payload: { jobId: job.id },
  });

  return { jobId: job.id };
}

/**
 * Worker entry: provision the entire order — add each domain + generate
 * verification token. User creation is deferred until the domain is
 * verified (Google rejects user creation on unverified domains).
 *
 * If a domain is auto-verified (Google sometimes verifies same-customer
 * domains immediately), we proceed to user creation right away.
 */
export async function executeOrderProvisioning(orderId: string): Promise<void> {
  const order = await prisma.order.findUnique({
    where: { id: orderId },
    include: {
      // A domain being cancelled or already removed is never set up again by a retry.
      // In the order the domains were entered (then by name): with two of them on one
      // recycled pool, the first one's admin is the one the pool is handed to, whatever
      // order Postgres happens to keep the rows in.
      domains: {
        where: { status: { notIn: ["cancelling", "cancelled"] }, removedAt: null },
        orderBy: [{ createdAt: "asc" }, { domain: "asc" }],
      },
    },
  });
  if (!order) throw new NotFoundError("Order");
  // A job queued before the order was cancelled sets nothing up.
  if (CLOSED_ORDER_STATUSES.includes(order.status)) {
    logger.info({ orderId, status: order.status }, "order is closed; provisioning skipped");
    return;
  }

  let allDomainsVerifiedAndProvisioned = true;
  // A domain whose users another run was placing at the same moment: that run sets
  // the statuses, so the order status is derived from the domains at the end.
  let anyBusy = false;
  // A domain a cancel took while this run worked: also derived from the domains.
  let anyClosed = false;

  for (const listed of order.domains) {
    // Read the domain afresh: a cancel may have taken it since the order was read (this
    // run works on one domain after another). From here on every write to it is
    // conditional (setOpenDomain): a cancel that comes meanwhile wins.
    const od = await prisma.orderDomain.findUnique({ where: { id: listed.id } });
    if (!od || !isOpenDomain(od)) {
      anyClosed = true;
      continue;
    }
    // Read the pool afresh for every domain: placing an earlier domain may have handed
    // a recycled pool over to the client's admin, so the account to act through changed.
    let admin = od.adminAccountId
      ? await prisma.adminAccount.findUnique({ where: { id: od.adminAccountId } })
      : null;
    if (!admin) {
      allDomainsVerifiedAndProvisioned = false;
      continue;
    }

    if (!(await setOpenDomain(od.id, { status: "provisioning" }))) {
      anyClosed = true;
      continue;
    }

    let add = await addDomainToWorkspace(od, admin);
    if (add.error) {
      // A hand-over (or hand-back) may have switched the account a recycled pool runs
      // through while these calls ran: they then went to an account that was being
      // demoted or deleted. Do them once more as the pool's current admin; only a refusal
      // of that account fails the domain.
      const now = await prisma.adminAccount.findUnique({ where: { id: admin.id } });
      if (now && now.impersonationEmail.trim().toLowerCase() !== admin.impersonationEmail.trim().toLowerCase()) {
        logger.info({ domain: od.domain, from: admin.impersonationEmail, to: now.impersonationEmail }, "pool changed hands during the domain add; trying again");
        admin = now;
        add = await addDomainToWorkspace(od, now);
      }
    }
    if (add.closed) {
      // a cancel took the domain while this run worked: nothing was added back
      anyClosed = true;
      continue;
    }
    if (add.busy) {
      // Another job kept the pool's lock: the domain is added by the domain-verify sweep
      // (every few minutes) or a Retry.
      await setOpenDomain(od.id, { status: "pending_provision", verifyLastError: ADD_BUSY_NOTE });
      allDomainsVerifiedAndProvisioned = false;
      continue;
    }
    if (add.error) {
      await setOpenDomain(od.id, { status: "failed", verifyLastError: add.error });
      allDomainsVerifiedAndProvisioned = false;
      continue;
    }
    const alreadyVerified = add.verified;

    if (alreadyVerified) {
      const marked = await setOpenDomain(od.id, {
        verificationStatus: "verified",
        verifiedAt: new Date(),
        verificationToken: null,
      });
      if (!marked) {
        anyClosed = true;
        continue;
      }
      const result = await provisionUsersForDomain(od.id);
      if (!result.allOk) allDomainsVerifiedAndProvisioned = false;
      if (result.busy) anyBusy = true;
    } else {
      // Domain added but DNS not yet verified.
      if (!(await setOpenDomain(od.id, { status: "pending_provision" }))) anyClosed = true;
      allDomainsVerifiedAndProvisioned = false;
    }
  }

  if (anyBusy || anyClosed || order.domains.length === 0) {
    // Another run sets the statuses, or a domain is being or has been cancelled: derive
    // the order's status from its domains.
    await refreshOrderStatus(orderId);
  } else {
    await prisma.order.updateMany({
      where: { id: orderId, status: { notIn: [...CLOSED_ORDER_STATUSES, ...BILLING_HOLD_STATUSES] } },
      data: { status: allDomainsVerifiedAndProvisioned ? "active" : "pending" },
    });
  }

  await writeAudit({
    eventType: allDomainsVerifiedAndProvisioned
      ? "order.provisioned"
      : "order.awaiting_verification",
    severity: "info",
    actorType: "system",
    targetType: "order",
    targetId: orderId,
    targetLabel: order.orderNumber,
  });
}

/** Why a domain was not added yet when another job kept its pool's lock (its verifyLastError). */
export const ADD_BUSY_NOTE =
  "Another job was working on this pool; the domain is added to Google on the next try (every few minutes).";

/** An order domain a run may still work on: not being or already cancelled, not removed. */
function isOpenDomain(d: { status: string; removedAt: Date | null }): boolean {
  return d.status !== "cancelling" && d.status !== "cancelled" && d.removedAt === null;
}

/**
 * Write to an order domain only while it is open (isOpenDomain): a cancel that started
 * meanwhile owns it. False when the cancel came first (nothing written).
 */
async function setOpenDomain(orderDomainId: string, data: Prisma.OrderDomainUpdateManyMutationInput): Promise<boolean> {
  const r = await prisma.orderDomain.updateMany({
    where: { id: orderDomainId, status: { notIn: ["cancelling", "cancelled"] }, removedAt: null },
    data,
  });
  return r.count > 0;
}

/**
 * withPoolLock, unless the caller already holds this pool's lock (then `fn` runs at once).
 */
function withPoolLockOnce<T>(poolId: string, fn: () => Promise<T>, waitMs: number) {
  if (holdsPoolLock(poolId)) return fn().then((value) => ({ acquired: true as const, value }));
  return withPoolLock(poolId, fn, { waitMs });
}

/** What adding an order domain to its pool's workspace came to. */
interface AddResult {
  /** Google already has the domain as verified */
  verified: boolean;
  /** why Google refused the add (the domain is then not in the workspace) */
  error?: string;
  /** a cancel took the domain meanwhile: nothing was added */
  closed?: boolean;
  /** another job kept the pool's lock: nothing was added (the next try adds it) */
  busy?: boolean;
}

/**
 * Add one order domain to its pool's workspace, and generate its verification token:
 *   1. the Site Verification token, saved and published as a TXT record even when the
 *      add fails, so DNS can start propagating
 *   2. is the domain in the workspace already (an earlier order, staff, a retry)?
 *   3. the add, unless step 2 found it
 * Steps 2-3 act as the pool's current run-as account. On a recycled pool they run under
 * the pool's lock, after the domain is read again: a cancel removes the domains of such a
 * pool under the same lock, so a domain a cancel took is never added back (closed).
 */
async function addDomainToWorkspace(od: { id: string; domain: string; dnsAccountId: string | null }, admin: AdminAccount): Promise<AddResult> {
  let tokenError: string | null = null;
  try {
    const token = await generateVerificationToken(admin.impersonationEmail, od.domain);
    if (!(await setOpenDomain(od.id, { verificationToken: token, verificationStatus: "pending_dns" }))) {
      return { verified: false, closed: true };
    }
    // Auto-add the verification TXT through the domain's DNS account (kept live; the
    // outcome is journaled for the order's progress). The domain-verify worker then polls
    // Google until the Directory flag flips and provisions users.
    const txt = await publishVerificationTxt(od, token, admin.id);
    if (txt.outcome === "error") logger.warn({ err: txt.error, domain: od.domain }, "DNS auto-TXT failed");
  } catch (err) {
    tokenError = (err as Error)?.message ?? "unknown error";
    logger.warn({ err, domain: od.domain }, "verification token generation failed");
  }

  if (!isRecycledPool(admin)) return getOrInsertDomain(od, admin, tokenError);
  const locked = await withPoolLockOnce(
    admin.id,
    async (): Promise<AddResult> => {
      const [now, pool] = await Promise.all([
        prisma.orderDomain.findUnique({ where: { id: od.id }, select: { status: true, removedAt: true } }),
        prisma.adminAccount.findUnique({ where: { id: admin.id } }),
      ]);
      if (!now || !isOpenDomain(now)) return { verified: false, closed: true };
      if (!pool) return { verified: false, error: "add domain: the domain's admin pool is gone" };
      return getOrInsertDomain(od, pool, tokenError);
    },
    POOL_LOCK_WAIT_MS,
  );
  return locked.acquired ? locked.value : { verified: false, busy: true };
}

/**
 * domains.insert of an order domain that is still open, acting as its pool's current
 * run-as account (a domain already there is fine). On a recycled pool it runs under the
 * pool's lock after the domain is read again, so a domain a cancel took is never added
 * back. "added" (or already there), "closed" (a cancel took it: nothing added), "busy"
 * (another job keeps the pool's lock: nothing added, the next sweep tries again). Throws
 * Google's refusal.
 */
export async function insertOpenOrderDomain(orderDomainId: string): Promise<"added" | "closed" | "busy"> {
  const insert = async (): Promise<"added" | "closed"> => {
    const od = await prisma.orderDomain.findUnique({ where: { id: orderDomainId }, include: { adminAccount: true } });
    if (!od || !isOpenDomain(od) || !od.adminAccount) return "closed";
    const pool = od.adminAccount;
    await assertPoolLockHeld(pool.id);
    await callGoogleApi(pool.impersonationEmail, ({ directory }) =>
      directory.domains.insert({ customer: pool.customerId ?? "my_customer", requestBody: { domainName: od.domain } }),
    ).catch((e: unknown) => {
      const msg = (e as Error)?.message ?? "";
      if (googleStatus(e) !== 409 && !/exists/i.test(msg)) throw e;
    });
    await markAdded(od.id);
    return "added";
  };
  const od = await prisma.orderDomain.findUnique({ where: { id: orderDomainId }, include: { adminAccount: true } });
  if (!od || !isOpenDomain(od) || !od.adminAccount) return "closed";
  if (!isRecycledPool(od.adminAccount)) return insert();
  const locked = await withPoolLockOnce(od.adminAccount.id, insert, 0);
  return locked.acquired ? locked.value : "busy";
}

/**
 * The domain is in its pool's workspace (added now, or there already): note when, once
 * (addedAt; the order's progress shows it), unless a cancel took the domain meanwhile.
 */
async function markAdded(orderDomainId: string): Promise<void> {
  await prisma.orderDomain.updateMany({
    where: { id: orderDomainId, addedAt: null, status: { notIn: ["cancelling", "cancelled"] }, removedAt: null },
    data: { addedAt: new Date() },
  });
}

/** Steps 2-3 of addDomainToWorkspace, acting as `admin`'s run-as account. */
async function getOrInsertDomain(
  od: { id: string; domain: string },
  admin: AdminAccount,
  tokenError: string | null,
): Promise<AddResult> {
  const runAs = admin.impersonationEmail;
  const customer = admin.customerId ?? "my_customer";
  try {
    const existing = await callGoogleApi(runAs, ({ directory }) =>
      directory.domains.get({ customer, domainName: od.domain }),
    );
    await markAdded(od.id);
    return { verified: existing.data.verified === true };
  } catch (err) {
    // 404: not in the workspace yet, added below
    if (googleStatus(err) !== 404) {
      logger.warn({ err, domain: od.domain }, "domains.get unexpected error; will try add");
    }
  }

  try {
    await assertPoolLockHeld(admin.id);
    await callGoogleApi(runAs, async ({ directory }) => {
      await directory.domains.insert({ customer, requestBody: { domainName: od.domain } });
    });
    await setOpenDomain(od.id, { addedAt: new Date() });
    return { verified: false };
  } catch (err) {
    if (err instanceof LockLostError) throw err;
    const status = googleStatus(err);
    const message = (err as Error)?.message ?? "unknown error";
    if (status === 409 || /already exists/i.test(message)) {
      await markAdded(od.id);
      return { verified: false };
    }
    logger.error({ err, domain: od.domain }, "domain add failed");
    const access = classifyAccessError(err).status;
    let hint = message;
    if (access === "admin_missing" || access === "dwd_missing" || access === "suspended") {
      hint = `Google refused the pool's admin ${runAs} (${message}). Fix the pool's access, then press Retry on the order.`;
    } else if (status === 403) {
      hint = `Google blocked add (403). Domain may be claimed elsewhere, or this admin lacks domain-management privileges. The verification TXT record has still been generated — share it with the client to start DNS propagation.`;
    }
    return { verified: false, error: `add domain: ${hint}` + (tokenError ? `; gen token: ${tokenError}` : "") };
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Creating a domain's users.
//
// Legacy pool: create every pending (and failed) user through its operator; the
// domain's designated admin goes first and is made super-admin right after it is
// created. Unchanged from before recycled pools.
//
// Recycled pool, all under the pool's lock:
//   - our operator in charge (a client is being placed):
//     1. count every account in Google (our operator included) and create as many of
//        the client's users as there are free seats, the designated admin first,
//        made super-admin right after it is created
//     2. check the system can act through that admin (a new account or admin role can
//        take Google minutes); until then the other users stay pending, with the
//        reason, and the sweep tries again every few minutes
//     3. hand the pool over: impersonationEmail becomes the client's admin, our operator
//        is demoted and deleted (poolHandover.service.ts), freeing its seat
//   - the client's admin in charge (after step 3, or a later order of the client):
//     4. create the remaining users through it, as many as there are free seats
// Nothing is placed while a cancel or recycle (a migration task) runs on the pool.
// Each run starts from what Google and the records say, so a retry or the sweep picks
// up wherever an earlier run stopped.
// ─────────────────────────────────────────────────────────────────────────────

type PassResult = { ok: number; failed: number; held: number };
const ZERO: PassResult = { ok: 0, failed: 0, held: 0 };

export interface DomainPlacement {
  allOk: boolean;
  ok: number;
  failed: number;
  /** users left pending (waiting for the hand-over, a seat, or a cancel on the pool) */
  held: number;
  /** another job held the pool: that job, or the next sweep, creates the users */
  busy?: boolean;
  /** why users were not created, for staff */
  note?: string;
}

const HOLD_HANDBACK =
  "A cancel on this pool is bringing our admin back right now; this user is created after that (tried again every few minutes).";
const HOLD_RECYCLE =
  "A recycle of this pool (a migration task) is still running; this user is created once it has finished (tried again every few minutes).";

// How the reasons a waiting user is given (holdBack) begin. holdKindOf reads them back for
// the order's progress, so each reason below starts with its lead.
const LEAD_ADMIN_SELF = "Created in Google; waiting until the system can act through it";
const LEAD_HANDOVER = "Waiting until the system can act through the client's admin";
const LEAD_NO_LICENSE = "Google refused this user for lack of a license";
const LEAD_UNREAD = "Google could not be read through";
const LEAD_LIST_LAG = "Google's list of accounts does not show every user created here yet";
const LEAD_OPERATOR_LEFT = /^Our admin \S+ is still in the workspace and holds a seat/;
const LEAD_TASK_STOPPED = /^The (cancel|recycle) of \S+ on this pool stopped/;

/** Why users wait for a migration task on the pool: still running, or stopped (failed) until staff press Retry. */
function holdForTask(task: InFlightTask): string {
  if (task.status !== "failed") return task.kind === "client_handback" ? HOLD_HANDBACK : HOLD_RECYCLE;
  const what = task.kind === "client_handback" ? "cancel" : "recycle";
  return (
    `The ${what} of ${task.clientDomain} on this pool stopped (migration task ${task.id.slice(0, 8)}, failed), and no user is created here until it has finished. ` +
    "Fix what that task says on the Migrations page and press Retry there; this user is created once the task has finished."
  );
}

/**
 * What a user left pending waits for, read from the reason holdBack gave it:
 *   admin_ready       the client's admin itself: created in Google, waiting until the
 *                     system can act through it (the hand-over then finishes it)
 *   handover          the hand-over to the client's admin (Google is setting it up)
 *   seat              Google has not released the seat of an account deleted a moment ago
 *   operator_removal  our admin, left behind by the hand-over, still holds a seat
 *   task              a cancel or recycle (migration task) runs on the pool
 *   task_stopped      that task stopped (failed) until staff press Retry on it
 *   google            Google could not be read, or its list lags; tried again
 * Null for no reason, or one this list does not know.
 */
export type HoldKind = "admin_ready" | "handover" | "seat" | "operator_removal" | "task" | "task_stopped" | "google";

export function holdKindOf(reason: string | null | undefined): HoldKind | null {
  if (!reason) return null;
  if (reason.startsWith(LEAD_ADMIN_SELF)) return "admin_ready";
  if (reason.startsWith(LEAD_HANDOVER)) return "handover";
  if (reason.startsWith(LEAD_NO_LICENSE)) return "seat";
  if (LEAD_OPERATOR_LEFT.test(reason)) return "operator_removal";
  if (reason === HOLD_HANDBACK || reason === HOLD_RECYCLE) return "task";
  if (LEAD_TASK_STOPPED.test(reason)) return "task_stopped";
  if (reason.startsWith(LEAD_UNREAD) || reason.startsWith(LEAD_LIST_LAG)) return "google";
  return null;
}

interface DomainState {
  status: string;
  removedAt: Date | null;
  order: { status: OrderStatus };
}

/** A domain being cancelled, or of a cancelled order, gets no new users. */
function isClosedDomain(d: DomainState): boolean {
  return d.status === "cancelling" || d.status === "cancelled" || d.removedAt !== null || CLOSED_ORDER_STATUSES.includes(d.order.status);
}

/**
 * Create the pending and failed users of one OrderDomain. Called inline during
 * provisioning (domain already verified), after a staff "Verify Now", by the
 * domain-verify sweep once the domain is verified, and by the sweeps again while
 * users wait for a recycled pool's hand-over.
 */
export async function provisionUsersForDomain(orderDomainId: string): Promise<DomainPlacement> {
  const od = await prisma.orderDomain.findUnique({
    where: { id: orderDomainId },
    select: {
      id: true,
      orderId: true,
      domain: true,
      adminAccountId: true,
      status: true,
      removedAt: true,
      order: { select: { status: true } },
    },
  });
  if (!od) throw new NotFoundError("OrderDomain");
  if (!od.adminAccountId) {
    return { allOk: false, ok: 0, failed: 0, held: 0, note: "This domain has no admin pool yet" };
  }
  if (isClosedDomain(od)) {
    return { allOk: false, ok: 0, failed: 0, held: 0, note: "This domain or its order is cancelled, so no users are created" };
  }
  const poolId = od.adminAccountId;

  // A client is landing on this pool: clear the idle markers (and delete a legacy
  // placeholder admin) before any user is created.
  await reclaimPoolForOrder(poolId);

  const pass = await placeDomainUsers(od, poolId);
  if (pass === "busy") {
    return {
      allOk: false,
      ok: 0,
      failed: 0,
      held: 0,
      busy: true,
      note: "Another job is working on this pool right now; it, or the next sweep a few minutes later, creates the users",
    };
  }

  await settleDomainStatus(od.id);

  if (pass.ok > 0) {
    await recordPoolEvent({
      adminAccountId: poolId,
      eventType: "domain_provisioned",
      clientLabel: od.domain,
      detail: `${pass.ok} user(s) provisioned.`,
    });
  }

  // Bubble up to order status
  await refreshOrderStatus(od.orderId);

  const note = pass.held > 0 ? await firstHoldReason(od.id) : null;
  return {
    allOk: pass.failed === 0 && pass.held === 0,
    ok: pass.ok,
    failed: pass.failed,
    held: pass.held,
    ...(note ? { note } : {}),
  };
}

interface DomainRef {
  id: string;
  domain: string;
}

async function placeDomainUsers(od: DomainRef, poolId: string): Promise<PassResult | "busy"> {
  const pool = await prisma.adminAccount.findUnique({ where: { id: poolId } });
  if (!pool) return ZERO;
  if (!isRecycledPool(pool)) return placeThroughRunAs(od.id, pool);
  // Who runs a recycled pool changes on hand-over and hand-back: place under its lock.
  const locked = await withPoolLock(poolId, () => placeOnRecycledPool(od, poolId));
  return locked.acquired ? locked.value : "busy";
}

function pendingUsers(orderDomainId: string): Promise<OrderUser[]> {
  return prisma.orderUser
    .findMany({ where: { orderDomainId, status: { in: ["pending", "failed"] } } })
    .then((users) => creationOrder(users));
}

/** Legacy pool: create every pending and failed user through its operator. */
async function placeThroughRunAs(orderDomainId: string, pool: AdminAccount): Promise<PassResult> {
  const runAs = pool.impersonationEmail;
  const sku = skuFor(pool);
  const users = await pendingUsers(orderDomainId);

  let ok = 0;
  let failed = 0;
  for (const u of users) {
    const r = await createOrderUser(runAs, sku, u);
    if (r.ok) {
      ok++;
      // The domain's designated admin is made super-admin right after it is created.
      if (u.isWorkspaceAdmin) await grantWorkspaceSuperAdmin(runAs, u);
    } else {
      failed++;
    }
  }
  return { ok, failed, held: 0 };
}

/** A recycled pool, under its lock (see the section comment). */
async function placeOnRecycledPool(od: DomainRef, poolId: string): Promise<PassResult> {
  const [pool, dom] = await Promise.all([
    prisma.adminAccount.findUnique({ where: { id: poolId } }),
    prisma.orderDomain.findUnique({
      where: { id: od.id },
      select: { status: true, removedAt: true, order: { select: { status: true } } },
    }),
  ]);
  // A cancel may have started while this run waited for the lock.
  if (!pool || !dom || isClosedDomain(dom)) return ZERO;
  const users = await pendingUsers(od.id);

  // A cancel brings our admin back, or a recycle moves the primary domain: no
  // hand-over, and no new account, until it has finished (a failed one: until staff
  // press Retry on it, which the users' reason says).
  const inFlight = await migrationInFlightTask(poolId);
  if (inFlight) return { ...ZERO, held: await holdBack(users, holdForTask(inFlight)) };

  let first: PassResult & { attempted: Set<string> } = { ...ZERO, attempted: new Set() };
  const handingOver = operatorOnSubdomain(pool);
  if (handingOver) {
    // Known from now on, so the sweep finishes this hand-over even if this run stops.
    if (!pool.operatorGoogleId) await recordOperatorGoogleId(pool);
    const r = await placeBeforeHandover(od, pool, users);
    if (!r.handedOver) return r;
    first = r;
  }

  let current = await prisma.adminAccount.findUnique({ where: { id: poolId } });
  if (!current || !runsAsClientAdmin(current)) return first;
  // An earlier hand-over that has not deleted our operator yet (Google refused, or that
  // run stopped right after the switch) left it holding a seat: delete it first. (A
  // hand-over in this run has just tried twice.)
  if (!handingOver && current.operatorRemovalPending) {
    await removeLeftoverOperatorLocked(current);
    current = (await prisma.adminAccount.findUnique({ where: { id: poolId } })) ?? current;
  }
  await assertPoolLockHeld(poolId);
  const rest = await placeThroughClientAdmin(od.id, current, first.attempted);
  return { ok: first.ok + rest.ok, failed: first.failed + rest.failed, held: first.held + rest.held };
}

/**
 * Steps 1-3 of a placement on a recycled pool whose operator is in charge (see above).
 * handedOver: the pool runs through the client's admin now, so the caller creates the
 * rest; attempted: users tried here (not retried right away).
 */
async function placeBeforeHandover(
  od: DomainRef,
  pool: AdminAccount,
  users: OrderUser[],
): Promise<PassResult & { handedOver: boolean; attempted: Set<string> }> {
  const attempted = new Set<string>();
  const result = { ok: 0, failed: 0, held: 0, handedOver: false, attempted };
  const operator = pool.impersonationEmail;
  const sku = skuFor(pool);

  let accounts: Map<string, { isAdmin: boolean; id?: string }>;
  try {
    accounts = await listWorkspaceAccounts(operator, pool.customerId);
  } catch (e) {
    const { status, message } = classifyAccessError(e);
    // Our operator is gone from Google (deleted by hand, say): when an admin of the
    // client already works, the pool is simply handed to it.
    if (status === "admin_missing" && (await handOverToWorkingClientAdmin(pool, od.id))) {
      return { ...result, handedOver: true };
    }
    const reason = `${LEAD_UNREAD} our admin ${operator}: ${message}`;
    if (ACCESS_PROBLEMS.includes(status)) result.failed = await failAll(users, `${reason}. Fix the pool's access, then retry the order.`);
    else result.held = await holdBack(users, `${reason}. Tried again every few minutes.`);
    return result;
  }
  // Google's list lags: accounts the system deleted a moment ago are not counted, and the
  // accounts it created a moment ago (the client's admin included: the same sweep, or a
  // Verify now just before) are looked up when the list does not show them yet.
  await dropDeletedAccounts(pool, accounts);
  try {
    await addUnlistedAccounts(pool, operator, accounts);
  } catch (e) {
    result.held = await holdBack(
      users,
      `${LEAD_LIST_LAG}, and looking them up failed (${(e as Error)?.message ?? e}). Tried again every few minutes.`,
    );
    return result;
  }
  const inGoogle = (u: { email: string }) => accounts.has(u.email.toLowerCase());
  let free = pool.totalLicenses - accounts.size;

  // The admin the pool is handed to: this domain's designated admin (the first in the
  // order users are created in), else an admin the client already has on another live
  // domain of this pool.
  const domainAdmins = creationOrder(
    await prisma.orderUser.findMany({
      where: { orderDomainId: od.id, isWorkspaceAdmin: true, status: { not: "deleted" } },
    }),
  );
  const own = domainAdmins[0] ?? null;
  const otherAdmins = (await liveClientAdmins(pool.id, { exceptDomainId: od.id })).filter(
    (o) => accounts.get(o.email.toLowerCase())?.isAdmin === true,
  );

  // No seat for the designated admin and no other admin of the client to hand over to.
  if (own && !inGoogle(own) && free < 1 && otherAdmins.length === 0) {
    // The pool's record counts the seats (totalLicenses), not Google: a seat added in
    // Google counts only once the pool's purchased seats are raised to match.
    const why =
      pool.totalLicenses < MIN_RECYCLED_POOL_SEATS || accounts.size === 1
        ? `this pool has ${pool.totalLicenses} seat(s) and our admin ${operator} holds it. Our admin can only be removed once the client's admin works, so the client's admin needs a seat of its own. Add a seat in Google and raise this pool's purchased seats to ${MIN_RECYCLED_POOL_SEATS} or more, then retry the order, or cancel this domain and order it on another pool.`
        : `the workspace has ${accounts.size} account(s), our admin ${operator} included, on ${pool.totalLicenses} seat(s). Free a seat in Google, or add one there and raise this pool's purchased seats to match, then retry the order.`;
    result.failed = await failAll(users, `No free seat in Google for the client's admin ${own.email}: ${why}`);
    return result;
  }

  // 1. As many new accounts as there are free seats, the designated admin first. An
  //    account that exists already (an earlier run) is finished after the hand-over.
  const noLicense: OrderUser[] = [];
  for (const u of users) {
    if (inGoogle(u)) continue;
    // Until the designated admin exists, the seats stay free for it: without an admin
    // of the client the pool can't be handed over and our operator keeps its seat.
    if (own && !inGoogle(own) && u.id !== own.id && otherAdmins.length === 0) break;
    if (free < 1) break;
    attempted.add(u.id);
    await assertPoolLockHeld(pool.id);
    const r = await createOrderUser(operator, sku, u, { holdNoLicense: true });
    if (r.created) {
      free -= 1;
      accounts.set(u.email.toLowerCase(), { isAdmin: false });
    }
    if (r.noLicense) {
      // The count left a seat, Google has none yet: the next account would be refused too.
      noLicense.push(u);
      break;
    }
    if (!r.ok) {
      result.failed += 1;
      continue;
    }
    result.ok += 1;
    if (!u.isWorkspaceAdmin) continue;
    await assertPoolLockHeld(pool.id);
    if (await grantWorkspaceSuperAdmin(operator, u)) accounts.set(u.email.toLowerCase(), { isAdmin: true });
  }
  const lic = await holdForLicense(pool, noLicense, accounts.size);
  result.held += lic.held;
  result.failed += lic.failed;

  // Who the pool can be handed to: this domain's designated admins that exist in
  // Google, then a super-admin the client already has on another domain of the pool.
  const remaining = users.filter((u) => !attempted.has(u.id));
  const ready = domainAdmins.filter(inGoogle);
  const candidates = [...ready, ...otherAdmins].slice(0, 3);
  if (candidates.length === 0) {
    if (remaining.length > 0 && noLicense.length > 0) {
      // The client's admin waits for a license Google has not released yet: so do the rest.
      const rest = await holdForLicense(pool, remaining, accounts.size);
      result.held += rest.held;
      result.failed += rest.failed;
    } else if (remaining.length > 0) {
      result.failed += await failAll(
        remaining,
        own
          ? `The client's admin ${own.email} is not in Google (its creation failed, see that user, or it was deleted), so the pool can't be handed to the client and our admin keeps its seat. Fix that, then retry the order.`
          : "No free seat in Google, and this pool has no client admin to hand it over to, so our admin keeps its seat. Free or add a seat in Google, then retry the order.",
      );
    }
    return result;
  }

  // A run that stopped between creating an admin and granting the role grants it now.
  for (const a of ready) {
    if (accounts.get(a.email.toLowerCase())?.isAdmin) continue;
    await assertPoolLockHeld(pool.id);
    if (await grantWorkspaceSuperAdmin(operator, a)) accounts.set(a.email.toLowerCase(), { isAdmin: true });
  }

  // 2-3. Hand over once the system can act through one of them.
  const outcome = await tryHandOver(pool, candidates.map((c) => c.email), od.domain);
  if (outcome.handedOver) return { ...result, handedOver: true };
  result.held += await holdForHandOver(remaining, outcome.waitingFor, outcome.why);
  return result;
}

type HandOverOutcome = { handedOver: true } | { handedOver: false; waitingFor: string; why: string };

/**
 * Hand the pool to the first of `emails` the system can act through (step 2-3). When
 * none works yet, the wait is journaled (client_admin_waiting); the sweep tries again
 * (sweepRecycledPools: a pool our operator runs while the client holds it).
 */
async function tryHandOver(pool: AdminAccount, emails: string[], label: string): Promise<HandOverOutcome> {
  let firstProbe: AccessProbe | null = null;
  for (const email of emails) {
    const probe = await probeAdminAccess(email, pool.customerId);
    if (probe.ok) {
      const r = await handOverPool(pool, email);
      if (r.handedOver) return { handedOver: true };
      return { handedOver: false, waitingFor: email.toLowerCase(), why: r.reason ?? "not handed over yet" };
    }
    firstProbe ??= probe;
  }
  const waitingFor = emails[0]!.toLowerCase();
  const why = firstProbe?.message ?? "not ready";
  // The sweep finishes the hand-over on its own once our operator's id is known.
  const known = await prisma.adminAccount.findUnique({ where: { id: pool.id }, select: { operatorGoogleId: true } });
  if (known && !known.operatorGoogleId) await recordOperatorGoogleId(pool);
  await recordPoolEventOnce(
    {
      adminAccountId: pool.id,
      eventType: "client_admin_waiting",
      clientLabel: label,
      adminEmail: waitingFor,
      detail: `Waiting until the system can act through the client's admin ${waitingFor} before handing the pool over (Google: ${why}). Checked again every few minutes.`.slice(0, 1000),
    },
    { after: HANDOVER_WAIT_EVENTS },
  );
  return { handedOver: false, waitingFor, why };
}

/** Users that wait for the hand-over, with the reason (the admin waited for gets its own). */
async function holdForHandOver(users: OrderUser[], waitingFor: string, why: string): Promise<number> {
  const self = users.filter((u) => u.email.toLowerCase() === waitingFor);
  const others = users.filter((u) => u.email.toLowerCase() !== waitingFor);
  return (
    (await holdBack(
      self,
      `${LEAD_ADMIN_SELF} (Google: ${why}). Checked again every few minutes; then our admin is removed and this user is finished.`,
    )) +
    (await holdBack(
      others,
      `${LEAD_HANDOVER} ${waitingFor} (Google: ${why}). Checked again every few minutes; then our admin is removed and this user is created.`,
    ))
  );
}

/**
 * The designated admins of the client on this pool's live domains (not being
 * cancelled, of an order that is not cancelled), in the order users are created.
 */
async function liveClientAdmins(
  poolId: string,
  opts: { exceptDomainId?: string; anyStatus?: boolean } = {},
): Promise<Array<OrderUser & { orderDomain: { domain: string } }>> {
  const admins = await prisma.orderUser.findMany({
    where: {
      adminAccountId: poolId,
      isWorkspaceAdmin: true,
      status: opts.anyStatus ? { not: "deleted" } : "active",
      ...(opts.exceptDomainId ? { orderDomainId: { not: opts.exceptDomainId } } : {}),
      orderDomain: { status: { notIn: ["cancelling", "cancelled"] }, removedAt: null },
      order: { status: { notIn: CLOSED_ORDER_STATUSES } },
    },
    include: { orderDomain: { select: { domain: true } } },
    orderBy: { createdAt: "asc" },
  });
  return admins;
}

/**
 * Hand the pool to an admin of the client the system can already act through (this
 * domain's designated admin, else one on another live domain of the pool), without
 * our operator. Used when the system can no longer act through our operator (deleted,
 * or demoted, by the client). Under the pool's lock.
 */
async function handOverToWorkingClientAdmin(pool: AdminAccount, orderDomainId: string | null): Promise<boolean> {
  const admins = await liveClientAdmins(pool.id, { anyStatus: true });
  const ordered = [
    ...creationOrder(admins.filter((a) => a.orderDomainId === orderDomainId)),
    ...admins.filter((a) => a.orderDomainId !== orderDomainId),
  ].slice(0, 3);
  for (const a of ordered) {
    if ((await probeAdminAccess(a.email, pool.customerId)).ok) {
      return (await handOverPool(pool, a.email)).handedOver;
    }
  }
  return false;
}

/**
 * Step 4: create users through the client's admin the pool runs through, as many as
 * there are free seats. A user without a seat waits while our operator, left behind by
 * a hand-over, still holds one (it is deleted on the next try); otherwise it fails with
 * the reason.
 */
async function placeThroughClientAdmin(orderDomainId: string, pool: AdminAccount, skip: Set<string>): Promise<PassResult> {
  const runAs = pool.impersonationEmail;
  const sku = skuFor(pool);
  const users = (await pendingUsers(orderDomainId)).filter((u) => !skip.has(u.id));
  if (users.length === 0) return ZERO;

  let accounts: Map<string, { isAdmin: boolean; id?: string }>;
  try {
    accounts = await listWorkspaceAccounts(runAs, pool.customerId);
  } catch (e) {
    const { status, message } = classifyAccessError(e);
    const reason = `${LEAD_UNREAD} the client's admin ${runAs}: ${message}`;
    if (ACCESS_PROBLEMS.includes(status)) {
      return {
        ...ZERO,
        failed: await failAll(
          users,
          `${reason}. While the client holds this pool the system works only through the client's admin; give it its access back, then retry the order.`,
        ),
      };
    }
    return { ...ZERO, held: await holdBack(users, `${reason}. Tried again every few minutes.`) };
  }

  const operator = ourOperatorEmail(pool);
  // Google's list can lag a delete: our operator the hand-over (or the sweep) deleted a
  // moment ago, or the users of a cancel, may still be listed; they are not counted. It
  // lags a create too: users created a moment ago are looked up when it does not show them.
  await dropDeletedAccounts(pool, accounts);
  try {
    await addUnlistedAccounts(pool, runAs, accounts);
  } catch (e) {
    return {
      ...ZERO,
      held: await holdBack(
        users,
        `${LEAD_LIST_LAG}, and looking them up failed (${(e as Error)?.message ?? e}). Tried again every few minutes.`,
      ),
    };
  }
  let free = pool.totalLicenses - accounts.size;
  // Our operator still holds a seat only while a hand-over has its removal pending
  // (operatorRemovalPending): the sweep deletes it, then these users are created.
  const operatorLeft = pool.operatorRemovalPending && !!operator && accounts.has(operator);
  let ok = 0;
  let failed = 0;
  const noSeat: OrderUser[] = [];
  // Google refused a user for lack of a license although the count left a seat (it has
  // not released the seat of an account deleted a moment ago, say our operator at the
  // hand-over): the next new accounts the count has seats for would be refused too.
  const noLicense: OrderUser[] = [];
  for (const u of users) {
    const exists = accounts.has(u.email.toLowerCase());
    if (!exists && free < 1) {
      noSeat.push(u);
      continue;
    }
    if (!exists && noLicense.length > 0) {
      noLicense.push(u);
      free -= 1;
      continue;
    }
    await assertPoolLockHeld(pool.id);
    const r = await createOrderUser(runAs, sku, u, { holdNoLicense: true });
    if (r.created) {
      free -= 1;
      accounts.set(u.email.toLowerCase(), { isAdmin: false });
    }
    if (r.noLicense) {
      noLicense.push(u);
      if (!r.created && !exists) free -= 1;
      continue;
    }
    if (r.ok) {
      ok++;
      if (u.isWorkspaceAdmin) {
        await assertPoolLockHeld(pool.id);
        await grantWorkspaceSuperAdmin(runAs, u);
      }
    } else {
      failed++;
    }
  }

  const lic = await holdForLicense(pool, noLicense, accounts.size);
  failed += lic.failed;
  let held = lic.held;
  if (noSeat.length > 0 && operatorLeft) {
    held += await holdBack(
      noSeat,
      `Our admin ${operator} is still in the workspace and holds a seat; the system is removing it (tried again every few minutes), then this user is created. If this user keeps waiting, delete ${operator} in this workspace's Google Admin console.`,
    );
  } else if (noSeat.length > 0) {
    failed += await failAll(
      noSeat,
      `No free seat in Google: the workspace has ${accounts.size} account(s) on ${pool.totalLicenses} seat(s). Free a seat in Google, or add one there and raise this pool's purchased seats to match, then retry the order.`,
    );
  }
  return { ok, failed, held };
}

/**
 * Leave out of `accounts` (Google's users.list, by address) what Google still lists
 * although the system deleted it a moment ago (its list lags a delete by seconds to
 * minutes): order users of this pool recorded deleted within SEAT_RELEASE_MS, matched by
 * their Google id (an account made again at the same address has another id and stays),
 * and, while the client holds the pool, our operator a hand-over deleted
 * (isDeletedOperatorEntry). Never the account the pool runs through.
 */
async function dropDeletedAccounts(pool: AdminAccount, accounts: Map<string, { isAdmin: boolean; id?: string }>): Promise<void> {
  if (accounts.size === 0) return;
  const deleted = await prisma.orderUser.findMany({
    where: {
      adminAccountId: pool.id,
      status: "deleted",
      googleUserId: { not: null },
      deletedAt: { gte: new Date(Date.now() - SEAT_RELEASE_MS) },
    },
    select: { googleUserId: true },
  });
  const gone = new Set(deleted.map((d) => d.googleUserId!));
  for (const [email, a] of accounts) {
    if (isRunAsEmail(pool, email)) continue;
    if ((a.id && gone.has(a.id)) || isDeletedOperatorEntry(pool, a.id)) accounts.delete(email);
  }
}

/** At most this many accounts are looked up per run when Google's list does not show them. */
const MAX_UNLISTED_LOOKUPS = 25;

/**
 * Add to `accounts` (Google's users.list, by address) the accounts the system created on
 * this pool that the list does not show yet (it lags a create by seconds to minutes): order
 * users of its live domains recorded active, or created with their record not settled
 * (pending or failed with a Google id). Each is looked up acting as `runAs` (users.get) and
 * counted only when Google has it under that address. Throws when Google did not answer.
 */
async function addUnlistedAccounts(
  pool: AdminAccount,
  runAs: string,
  accounts: Map<string, { isAdmin: boolean; id?: string }>,
): Promise<void> {
  const recorded = await prisma.orderUser.findMany({
    where: {
      adminAccountId: pool.id,
      orderDomain: { removedAt: null },
      OR: [{ status: "active" }, { status: { in: ["pending", "failed"] }, googleUserId: { not: null } }],
    },
    select: { email: true },
  });
  const missing = [...new Set(recorded.map((r) => r.email.toLowerCase()))].filter((e) => !accounts.has(e));
  for (const email of missing.slice(0, MAX_UNLISTED_LOOKUPS)) {
    const found = await getUserOrNull(runAs, email);
    if (found?.primaryEmail && found.primaryEmail.toLowerCase() === email) {
      accounts.set(email, { isAdmin: found.isAdmin === true, id: found.id ?? undefined });
    }
  }
}

/** The designated admin(s) first, then by address. */
function creationOrder<T extends { isWorkspaceAdmin: boolean; emailPrefix: string }>(users: T[]): T[] {
  return [...users].sort(
    (a, b) => Number(b.isWorkspaceAdmin) - Number(a.isWorkspaceAdmin) || a.emailPrefix.localeCompare(b.emailPrefix),
  );
}

/** Leave users pending with the reason; the sweeps try them again. */
async function holdBack(users: Array<{ id: string }>, reason: string): Promise<number> {
  if (users.length === 0) return 0;
  const r = await prisma.orderUser.updateMany({
    where: { id: { in: users.map((u) => u.id) }, status: { in: ["pending", "failed"] } },
    data: { status: "pending", errorMessage: reason.slice(0, 1000) },
  });
  return r.count;
}

/** Mark users failed with the reason (staff fixes the cause and retries the order). */
async function failAll(users: Array<{ id: string }>, reason: string): Promise<number> {
  if (users.length === 0) return 0;
  const r = await prisma.orderUser.updateMany({
    where: { id: { in: users.map((u) => u.id) }, status: { in: ["pending", "failed"] } },
    data: { status: "failed", errorMessage: reason.slice(0, 1000) },
  });
  return r.count;
}

/**
 * How long after the system deleted accounts on a pool a refusal for lack of a license
 * is taken for Google still releasing their seats (Google: up to 24 hours).
 */
const SEAT_RELEASE_MS = 26 * 3600_000;

/** Journal entries of the system deleting accounts on a pool (their seats go back to Google). */
const ACCOUNT_DELETION_EVENTS = [
  "operator_handed_over",
  "operator_removed",
  "operator_replaced",
  "seat_freed",
  "way_in_removed",
  "domain_users_purged",
  "domain_cancelled",
  "domain_removed",
  "client_users_deleted",
  "pool_available",
];

/** When the system last deleted an account on the pool, or null. */
async function lastAccountDeletion(poolId: string): Promise<Date | null> {
  const [event, user] = await Promise.all([
    prisma.adminPoolEvent.findFirst({
      where: { adminAccountId: poolId, eventType: { in: ACCOUNT_DELETION_EVENTS } },
      orderBy: { createdAt: "desc" },
      select: { createdAt: true },
    }),
    prisma.orderUser.findFirst({
      where: { adminAccountId: poolId, deletedAt: { not: null } },
      orderBy: { deletedAt: "desc" },
      select: { deletedAt: true },
    }),
  ]);
  const times = [event?.createdAt, user?.deletedAt].filter((d): d is Date => !!d).map((d) => d.getTime());
  return times.length > 0 ? new Date(Math.max(...times)) : null;
}

/**
 * Users Google refused for lack of a license although the count of accounts left them
 * a seat. Within a day of the system deleting accounts on the pool (a hand-over, a
 * cancel), Google is still releasing those seats: the users wait, and the sweep tries
 * them again every few minutes. Otherwise the seat count must be off: they fail, with
 * what to check.
 */
async function holdForLicense(
  pool: AdminAccount,
  users: OrderUser[],
  accounts: number,
): Promise<{ held: number; failed: number }> {
  if (users.length === 0) return { held: 0, failed: 0 };
  const counts = `the workspace has ${accounts} account(s) on ${pool.totalLicenses} seat(s)`;
  const last = await lastAccountDeletion(pool.id);
  if (last && Date.now() - last.getTime() < SEAT_RELEASE_MS) {
    const at = `${last.toISOString().slice(0, 16).replace("T", " ")} UTC`;
    return {
      held: await holdBack(
        users,
        `${LEAD_NO_LICENSE}, although ${counts}: Google has not yet released the seat of an account deleted at ${at} (that can take up to 24 hours). Tried again every few minutes; nothing to do unless it still waits a day after that.`,
      ),
      failed: 0,
    };
  }
  return {
    held: 0,
    failed: await failAll(
      users,
      `Google refuses this user for lack of a license, although ${counts} and no account was deleted here in the last day. Check the subscription's seat count in Google (and this pool's seat count), then retry the order.`,
    ),
  };
}

/** Why a domain's users wait, from the first one still pending. */
async function firstHoldReason(orderDomainId: string): Promise<string | null> {
  const u = await prisma.orderUser.findFirst({
    where: { orderDomainId, status: "pending", errorMessage: { not: null } },
    orderBy: { updatedAt: "desc" },
    select: { errorMessage: true },
  });
  return u?.errorMessage ?? null;
}

/** Pending users keep the domain provisioning; then failed users mark it failed; else active. */
async function settleDomainStatus(orderDomainId: string): Promise<void> {
  const users = await prisma.orderUser.findMany({ where: { orderDomainId }, select: { status: true } });
  const anyPending = users.some((u) => u.status === "pending");
  const anyFailed = users.some((u) => u.status === "failed");
  // A cancel that started meanwhile owns the domain's status.
  await prisma.orderDomain.updateMany({
    where: { id: orderDomainId, status: { notIn: ["cancelling", "cancelled"] } },
    data: { status: anyPending ? "provisioning" : anyFailed ? "failed" : "active" },
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// The recycled-pool sweep (every few minutes, from the domain-verify worker), for
// pools a client is on, with no cancel or recycle running. It works from the pool
// rows, not from the journal:
//   - a hand-over has not deleted our operator yet (operatorRemovalPending: Google
//     refused, or the run stopped right after the switch): delete it
//   - verified domains with users still pending (waiting for the hand-over, a seat,
//     or a cancel that has finished since): place them again
//   - a hand-over is due: our operator runs a pool that is not idle and whose client
//     still has a live domain with an active designated admin (a placement that could
//     not hand over yet, and every user exists already; or a cancel of some of the
//     client's domains brought our operator back): probe that admin and hand over.
//     Only once our operator's Google id is known (operatorGoogleId, recorded by every
//     placement and hand-over of this build), so a placement the previous build
//     started is left to staff (Retry).
// Unlike the domain sweep this has no age limit, so a recycled pool's waiting users
// are always finished ("checked again every few minutes" in their messages).
// ─────────────────────────────────────────────────────────────────────────────

export async function sweepRecycledPools(opts: { skipDomainIds?: string[] } = {}): Promise<{
  handedOver: number;
  operatorsRemoved: number;
  /** order domains whose waiting users were placed again */
  resumed: string[];
}> {
  // domains the caller placed a moment ago (the domain-verify sweep's first step): not
  // placed twice in one sweep, nor their pool's hand-over tried again right away
  const skip = new Set(opts.skipDomainIds ?? []);
  const pools = await prisma.adminAccount.findMany({
    where: { status: "active", placeholderDomain: { not: null }, isPlaceholder: false },
    select: {
      id: true,
      impersonationEmail: true,
      consoleEmail: true,
      isPlaceholder: true,
      placeholderEmail: true,
      placeholderDomain: true,
      idleSince: true,
      operatorGoogleId: true,
      operatorRemovalPending: true,
    },
  });
  const recycled = pools.filter((p) => isRecycledPool(p));
  const ids = recycled.map((p) => p.id);
  const [withLiveAdmin, pendingDomains] = await Promise.all([
    ids.length === 0
      ? Promise.resolve([])
      : prisma.orderUser.findMany({
          where: {
            adminAccountId: { in: ids },
            isWorkspaceAdmin: true,
            status: "active",
            orderDomain: { status: { notIn: ["cancelling", "cancelled"] }, removedAt: null },
            order: { status: { notIn: CLOSED_ORDER_STATUSES } },
          },
          select: { adminAccountId: true },
          distinct: ["adminAccountId"],
        }),
    ids.length === 0
      ? Promise.resolve([])
      : prisma.orderDomain.findMany({
          where: {
            adminAccountId: { in: ids },
            status: { notIn: ["cancelling", "cancelled"] },
            removedAt: null,
            verificationStatus: "verified",
            // an unpaid (suspended) order gets no new accounts by itself either
            order: { status: { notIn: [...CLOSED_ORDER_STATUSES, ...BILLING_HOLD_STATUSES] } },
            users: { some: { status: "pending" } },
          },
          select: { id: true, adminAccountId: true },
          orderBy: { createdAt: "asc" },
        }),
  ]);
  const liveAdmin = new Set(withLiveAdmin.map((u) => u.adminAccountId));
  const pendingByPool = new Map<string, string[]>();
  const justPlaced = new Set<string>();
  for (const d of pendingDomains) {
    if (!d.adminAccountId) continue;
    if (skip.has(d.id)) {
      justPlaced.add(d.adminAccountId);
      continue;
    }
    pendingByPool.set(d.adminAccountId, [...(pendingByPool.get(d.adminAccountId) ?? []), d.id]);
  }

  let handedOver = 0;
  let operatorsRemoved = 0;
  const resumed: string[] = [];
  for (const p of recycled) {
    const left = runsAsClientAdmin(p) && p.operatorRemovalPending;
    const due = operatorOnSubdomain(p) && p.idleSince === null && p.operatorGoogleId !== null && liveAdmin.has(p.id);
    const domains = pendingByPool.get(p.id) ?? [];
    if (!due && !left && domains.length === 0) continue;
    try {
      if (await migrationInFlight(p.id)) continue;
      const before = operatorOnSubdomain(p);
      if (left && (await removeLeftoverOperator(p.id)) === "removed") operatorsRemoved++;
      for (const id of domains) {
        await provisionUsersForDomain(id);
        resumed.push(id);
      }
      if (due && domains.length === 0 && !justPlaced.has(p.id)) await completeHandover(p.id);
      const after = await prisma.adminAccount.findUnique({ where: { id: p.id } });
      if (before && after && runsAsClientAdmin(after)) handedOver++;
    } catch (e) {
      logger.warn({ err: e, adminAccountId: p.id }, "recycled pool sweep failed for a pool");
    }
  }
  return { handedOver, operatorsRemoved, resumed };
}

/**
 * Steps 2-3 for a pool our operator runs while the client holds it: a placement that
 * created every user but could not hand over yet (the client's admin was not usable at
 * the time), or a cancel of some of the client's domains that brought our operator
 * back. Under the pool's lock.
 */
async function completeHandover(poolId: string): Promise<boolean> {
  const locked = await withPoolLock(poolId, async () => {
    const pool = await prisma.adminAccount.findUnique({ where: { id: poolId } });
    if (!pool || !operatorOnSubdomain(pool) || pool.isPlaceholder || pool.idleSince) return false;
    if (await migrationInFlight(poolId)) return false;
    let accounts: Map<string, { isAdmin: boolean }>;
    try {
      accounts = await listWorkspaceAccounts(pool.impersonationEmail, pool.customerId);
    } catch (e) {
      // Our operator was deleted or demoted (by the client): hand the pool to an admin
      // of the client that works, if there is one.
      if (ACCESS_PROBLEMS.includes(classifyAccessError(e).status)) return handOverToWorkingClientAdmin(pool, null);
      logger.warn({ err: e, adminAccountId: poolId }, "hand-over check: Google could not be read through our admin");
      return false;
    }
    const admins = (await liveClientAdmins(poolId)).filter((a) => accounts.has(a.email.toLowerCase()));
    if (admins.length === 0) return false;
    for (const a of admins) {
      if (accounts.get(a.email.toLowerCase())?.isAdmin) continue;
      await assertPoolLockHeld(poolId);
      await grantWorkspaceSuperAdmin(pool.impersonationEmail, a);
    }
    const outcome = await tryHandOver(pool, admins.slice(0, 3).map((a) => a.email), admins[0]!.orderDomain.domain);
    return outcome.handedOver;
  });
  return locked.acquired && locked.value;
}

/**
 * Google refused a new account (or its license) because no license is left: with
 * automatic licensing on, users.insert itself fails ("Insufficient licenses for one or
 * more products that are set to automatically assign licenses to new users").
 */
function noLicenseLeft(err: unknown): boolean {
  const msg = (err as Error)?.message ?? "";
  return /insufficient licen|not enough licen|no (free |available )?licen[cs]e|licen[cs]es? (are )?(exhausted|used up)|user limit/i.test(msg);
}

/**
 * Create one order user in Google (or take over its account when an earlier attempt
 * created it) and assign its license, then record the outcome on the user.
 * created: a new account was made (it takes a seat).
 * noLicense (only with opts.holdNoLicense): Google refused for lack of a license; the
 * user is left as it was, for the caller to hold or fail with the reason.
 */
async function createOrderUser(
  runAs: string,
  sku: { productId: string; skuId: string },
  u: OrderUser,
  opts: { holdNoLicense?: boolean } = {},
): Promise<{ ok: boolean; created: boolean; noLicense?: boolean }> {
  let googleUserId: string | null = null;
  let tempPassword: string | null = null;
  let created = false;

  try {
    // Step 1: create the user (or skip if it already exists from a prior attempt)
    try {
      // If staff supplied a permanent password, use it as-is. Otherwise
      // generate a temporary password and force change on first login.
      const usePermanent = u.passwordIsPermanent && u.tempPassword;
      tempPassword = usePermanent ? u.tempPassword! : generateTemporaryPassword();
      const userRes = await callGoogleApi(runAs, async ({ directory }) => {
        return directory.users.insert({
          requestBody: {
            primaryEmail: u.email,
            name: { givenName: u.givenName!, familyName: u.familyName! },
            password: tempPassword!,
            changePasswordAtNextLogin: !usePermanent,
          },
        });
      });
      googleUserId = userRes.data.id ?? null;
      created = true;
    } catch (err) {
      const e = err as { code?: number; status?: number; httpStatus?: number; message?: string };
      const status = e.httpStatus ?? e.code ?? e.status;
      const msg = e.message ?? "";
      const alreadyExists =
        status === 409 ||
        /entity already exists/i.test(msg) ||
        /already exists/i.test(msg) ||
        /duplicate/i.test(msg);
      if (alreadyExists) {
        // User already exists from a previous attempt — fetch and proceed with license assignment.
        const existing = await callGoogleApi(runAs, async ({ directory }) => {
          return directory.users.get({ userKey: u.email });
        });
        googleUserId = existing.data.id ?? null;
        tempPassword = null; // original temp password is no longer known
        logger.info({ email: u.email }, "user already exists — re-using existing Google account");
      } else {
        throw err;
      }
    }

    // Step 2: assign license (skip if already assigned)
    try {
      await callGoogleApi(runAs, async ({ licensing }) => {
        await licensing.licenseAssignments.insert({
          productId: sku.productId,
          skuId: sku.skuId,
          requestBody: { userId: u.email },
        });
      });
    } catch (err) {
      const e = err as { code?: number; status?: number; httpStatus?: number; message?: string };
      const status = e.httpStatus ?? e.code ?? e.status;
      const msg = e.message ?? "";
      // Treat "already assigned / already has a license" as success.
      const alreadyHasLicense =
        status === 409 ||
        /already (assign|has)/i.test(msg) ||
        /already has a license/i.test(msg) ||
        /duplicate/i.test(msg);
      if (alreadyHasLicense) {
        logger.info({ email: u.email }, "license already assigned to user — treating as success");
      } else {
        throw err;
      }
    }

    await prisma.orderUser.update({
      where: { id: u.id },
      data: {
        status: "active",
        provisionedAt: new Date(),
        googleUserId,
        ...(tempPassword ? { tempPassword } : {}),
        errorMessage: null,
      },
    });
    return { ok: true, created };
  } catch (err) {
    if (opts.holdNoLicense && noLicenseLeft(err)) {
      logger.warn({ err, email: u.email }, "Google has no license for this user right now");
      if (googleUserId) await prisma.orderUser.update({ where: { id: u.id }, data: { googleUserId } });
      return { ok: false, created, noLicense: true };
    }
    const e = err as { message?: string };
    logger.error({ err, email: u.email }, "user create failed");
    await prisma.orderUser.update({
      where: { id: u.id },
      data: {
        status: "failed",
        errorMessage: e.message ?? "unknown",
        ...(googleUserId ? { googleUserId } : {}),
      },
    });
    return { ok: false, created };
  }
}

/**
 * Grant Google super-admin to a domain's designated order user, so the client can
 * self-manage their workspace at admin.google.com (one pool = one client, so there is
 * no other client to protect). makeAdmin is idempotent. Returns false when Google
 * refused (logged; a recycled pool's placement grants it again before the hand-over).
 */
async function grantWorkspaceSuperAdmin(
  impersonationEmail: string,
  user: { id: string; email: string; orderId: string; adminAccountId: string | null },
): Promise<boolean> {
  try {
    await callGoogleApi(impersonationEmail, async ({ directory }) => {
      await directory.users.makeAdmin({
        userKey: user.email,
        requestBody: { status: true },
      });
    });
    await writeAudit({
      eventType: "order_user.granted_admin",
      actorType: "system",
      targetType: "order_user",
      targetId: user.id,
      targetLabel: user.email,
      adminAccountId: user.adminAccountId ?? undefined,
      payload: { orderId: user.orderId },
    });
    if (user.adminAccountId) {
      await recordPoolEvent({
        adminAccountId: user.adminAccountId,
        eventType: "admin_granted",
        adminEmail: user.email,
        detail: "First user of the domain granted Google super-admin.",
      });
    }
    return true;
  } catch (err) {
    logger.warn(
      { err, email: user.email },
      "makeAdmin (designated admin) failed — grant manually or re-provision",
    );
    return false;
  }
}

/** The order a whole-order cancel is closing itself (it journals its own order.cancelled). */
const closingOrder = new AsyncLocalStorage<string>();

/**
 * Run a whole-order cancel's work (`fn`) for `orderId`: when the order closes on the way
 * (refreshOrderStatus, its last domain cancelled), the cancel journals that itself, with
 * its own report, so refreshOrderStatus writes no order.cancelled entry of its own.
 */
export function whileClosingOrder<T>(orderId: string, fn: () => Promise<T>): Promise<T> {
  return closingOrder.run(orderId, fn);
}

/**
 * Re-derive the order's overall status from its constituent domains. A cancelled or
 * deleted order keeps its status: the migration runner finishes cancels later (a
 * hand-back, a primary swap) and must not bring the order back. A billing state
 * (suspended, pending_delete, expired) is kept too: a placement, or a cancel that did
 * not finish, never lifts it.
 *
 * An order whose every domain is cancelled on recycled pools (cancelledOnRecycledPools)
 * is cancelled: their cancels finish later, in hand-back tasks, and nothing else would
 * close the order. That is journaled as order.cancelled (`opts.actor`: who cancelled the
 * last domain; else the system), unless a whole-order cancel is closing it (it journals
 * that itself: whileClosingOrder). Orders with a domain on a legacy pool, or removed by a
 * primary swap, keep the previous build's rule (I5): never cancelled here.
 */
export async function refreshOrderStatus(
  orderId: string,
  opts: { actor?: { actorId?: string; actorEmail?: string } } = {},
): Promise<void> {
  const order = await prisma.order.findUnique({ where: { id: orderId }, select: { status: true, orderNumber: true } });
  if (!order || CLOSED_ORDER_STATUSES.includes(order.status)) return;
  const domains = await prisma.orderDomain.findMany({
    where: { orderId },
    select: {
      id: true,
      status: true,
      verificationStatus: true,
      adminAccount: {
        select: { impersonationEmail: true, consoleEmail: true, isPlaceholder: true, placeholderEmail: true, placeholderDomain: true },
      },
    },
  });
  if (domains.length === 0) return;
  const allActive = domains.every((d) => d.status === "active" && d.verificationStatus === "verified");
  const anyFailed = domains.some((d) => d.status === "failed");
  const anyVerified = domains.some((d) => d.verificationStatus === "verified");

  let next: "pending" | "active" | "partially_active" | "cancelled";
  if (domains.every((d) => d.status === "cancelled") && (await cancelledOnRecycledPools(domains))) next = "cancelled";
  else if (allActive) next = "active";
  else if (anyVerified || anyFailed) next = "partially_active";
  else next = "pending";

  // Re-checked in the write: a cancel may have closed the order meanwhile, or billing
  // suspended it.
  const keep = next === "cancelled" ? CLOSED_ORDER_STATUSES : [...CLOSED_ORDER_STATUSES, ...BILLING_HOLD_STATUSES];
  const r = await prisma.order.updateMany({
    where: { id: orderId, status: { notIn: keep } },
    data: { status: next },
  });
  if (next === "cancelled" && r.count > 0 && closingOrder.getStore() !== orderId) {
    await writeAudit({
      eventType: "order.cancelled",
      actorType: opts.actor?.actorId || opts.actor?.actorEmail ? "staff" : "system",
      actorId: opts.actor?.actorId,
      actorEmail: opts.actor?.actorEmail,
      targetType: "order",
      targetId: orderId,
      targetLabel: order.orderNumber,
      payload: { reason: "every domain of the order is cancelled", statusBefore: order.status, domainsCancelled: domains.length },
    });
  }
}

/**
 * True when every one of these (cancelled) domains was cancelled on a recycled pool: its
 * pool is a recycled one, and its removal was not a primary swap's (a legacy pool's first
 * cancel, which converts the pool).
 */
async function cancelledOnRecycledPools(
  domains: Array<{ id: string; adminAccount: Parameters<typeof isRecycledPool>[0] | null }>,
): Promise<boolean> {
  if (!domains.every((d) => d.adminAccount && isRecycledPool(d.adminAccount))) return false;
  const tasks = await prisma.migrationTask.findMany({
    where: { orderDomainId: { in: domains.map((d) => d.id) } },
    orderBy: { createdAt: "desc" },
    select: { orderDomainId: true, steps: true },
  });
  const newest = new Map<string, unknown>();
  for (const t of tasks) if (t.orderDomainId && !newest.has(t.orderDomainId)) newest.set(t.orderDomainId, t.steps);
  return [...newest.values()].every((steps) => taskKindOf(steps) !== "primary_swap");
}
