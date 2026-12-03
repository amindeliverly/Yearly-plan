import { prisma } from "../../lib/database.js";
import { config } from "../../lib/config.js";
import { logger } from "../../lib/logger.js";
import { NotFoundError, AppError } from "../../lib/errors.js";
import { writeAudit } from "../audit/audit.service.js";
import { CancelIncompleteError, cancelOrder } from "../orders/orderCancellation.service.js";
import { CLOSED_ORDER_STATUSES } from "../orders/orderProvisioningEngine.js";
import { stripeConfigured } from "./stripe.client.js";

function addDays(d: Date, days: number): Date {
  const next = new Date(d);
  next.setDate(next.getDate() + days);
  return next;
}

/**
 * Stripe new-order timers — set on creation. If client doesn't pay within
 * BILLING_NEW_ORDER_SUSPEND_DAYS (default 7), auto-suspend. If still unpaid by
 * BILLING_NEW_ORDER_DELETE_DAYS (default 9), permanently delete.
 */
export async function scheduleStripeNewOrder(orderId: string) {
  // Without Stripe there is no way for the client to pay, so never arm the
  // auto-suspend / auto-delete timers (they would delete a paying client).
  if (!stripeConfigured()) {
    logger.warn({ orderId }, "Stripe is not configured; new-order auto-suspend/delete timers not set");
    return;
  }
  const now = new Date();
  await prisma.order.update({
    where: { id: orderId },
    data: {
      scheduledSuspendAt: addDays(now, config.BILLING_NEW_ORDER_SUSPEND_DAYS),
      scheduledDeleteAt: addDays(now, config.BILLING_NEW_ORDER_DELETE_DAYS),
    },
  });
}

/**
 * Stripe renewal failure — set timers relative to the renewal date.
 * Different cadence: 3 days to suspend, 7 days to delete from renewal date.
 */
export async function scheduleStripeRenewalFailure(orderId: string) {
  const order = await prisma.order.findUnique({ where: { id: orderId } });
  if (!order) throw new NotFoundError("Order");
  const base = order.renewalDate ?? new Date();
  await prisma.order.update({
    where: { id: orderId },
    data: {
      scheduledSuspendAt: addDays(base, config.BILLING_RENEWAL_SUSPEND_DAYS),
      scheduledDeleteAt: addDays(base, config.BILLING_RENEWAL_DELETE_DAYS),
    },
  });
}

/**
 * Called after a successful payment — clear any pending lifecycle timers and
 * restore the order to active if it was suspended.
 */
export async function clearLifecycleTimers(orderId: string) {
  const order = await prisma.order.findUnique({ where: { id: orderId } });
  if (!order) return;
  await prisma.order.update({
    where: { id: orderId },
    data: {
      scheduledSuspendAt: null,
      scheduledDeleteAt: null,
      ...(order.status === "suspended" || order.status === "pending_delete"
        ? { status: "active", suspendedAt: null, reactivatedAt: new Date() }
        : {}),
    },
  });
}

/**
 * Move an order to suspended state. Records timestamp; does NOT touch Google
 * (suspension on Google's side is out of scope — but the user accounts could
 * be suspended via the Directory API in a future iteration).
 */
export async function suspendOrder(orderId: string, opts: { actorEmail?: string } = {}) {
  const order = await prisma.order.findUnique({ where: { id: orderId } });
  if (!order) throw new NotFoundError("Order");
  if (order.status === "cancelled" || order.status === "deleted") {
    throw new AppError(409, "INVALID_STATE", "Order is already cancelled or deleted");
  }
  await prisma.order.update({
    where: { id: orderId },
    data: {
      status: "suspended",
      suspendedAt: new Date(),
    },
  });
  await writeAudit({
    eventType: "order.suspended",
    actorType: opts.actorEmail ? "staff" : "system",
    actorEmail: opts.actorEmail,
    targetType: "order",
    targetId: orderId,
    targetLabel: order.orderNumber,
    severity: "warning",
    payload: { paymentMethod: order.paymentMethod },
  });
}

/**
 * Restore a suspended order — clear timers and timestamp.
 */
export async function reactivateOrder(orderId: string, opts: { actorEmail?: string } = {}) {
  const order = await prisma.order.findUnique({ where: { id: orderId } });
  if (!order) throw new NotFoundError("Order");
  if (order.status !== "suspended" && order.status !== "pending_delete") {
    throw new AppError(409, "INVALID_STATE", "Order is not suspended");
  }
  await prisma.order.update({
    where: { id: orderId },
    data: {
      status: "active",
      suspendedAt: null,
      scheduledSuspendAt: null,
      scheduledDeleteAt: null,
      reactivatedAt: new Date(),
    },
  });
  await writeAudit({
    eventType: "order.reactivated",
    actorType: opts.actorEmail ? "staff" : "system",
    actorEmail: opts.actorEmail,
    targetType: "order",
    targetId: orderId,
    targetLabel: order.orderNumber,
    severity: "info",
  });
}

/** What Delete now tells staff beyond "done": the whole-order cancel's own report. */
export interface LifecycleDeleteReport {
  /** domains Google did not remove (a legacy pool's order is deleted anyway, as before) */
  notCancelled?: Array<{ domain: string; error: string }>;
  /** recycled pools the cancel emptied that are not offered to new clients yet */
  poolsNotAvailable?: string[];
  /** notes on domains (a domain without a pool: nothing removed in Google) */
  notes?: string[];
}

/**
 * Final deletion — actually cancels users + domains in Google via the existing
 * cancellation flow, then marks the order as deleted. What the cancel reports beyond
 * "done" (a domain Google did not remove, a pool not offered yet, notes) is returned, so
 * staff see it as they do after Cancel order.
 *
 * When the cancel can't finish (Google refuses to remove a domain of a recycled pool, the
 * pool lost our API access, a pool stays busy), the order is not marked deleted, since its
 * domains or users are still in Google: see stopLifecycleDelete.
 */
export async function lifecycleDeleteOrder(
  orderId: string,
  opts: { actorEmail?: string; actorId?: string } = {},
): Promise<LifecycleDeleteReport> {
  const order = await prisma.order.findUnique({ where: { id: orderId } });
  if (!order) throw new NotFoundError("Order");

  // Run the same cancellation flow as a manual cancel — kills users + domains
  // in Google, then marks the order cancelled.
  let cancelled: LifecycleDeleteReport;
  try {
    cancelled = await cancelOrder(orderId, {
      actorId: opts.actorId,
      actorEmail: opts.actorEmail,
    });
  } catch (err) {
    await stopLifecycleDelete(order, opts, err);
    throw err;
  }

  // Override the final status to "deleted" (the cancellation flow sets it to
  // "cancelled", but for billing-driven removals we mark "deleted" to
  // distinguish them in reports).
  await prisma.order.update({
    where: { id: orderId },
    data: {
      status: "deleted",
      scheduledSuspendAt: null,
      scheduledDeleteAt: null,
    },
  });
  await writeAudit({
    eventType: "order.lifecycle_deleted",
    actorType: opts.actorEmail ? "staff" : "system",
    actorEmail: opts.actorEmail,
    actorId: opts.actorId,
    targetType: "order",
    targetId: orderId,
    targetLabel: order.orderNumber,
    severity: "critical",
    payload: { paymentMethod: order.paymentMethod },
  });
  // What the cancel said beyond "done", each with why and what to do: a domain Google did
  // not remove (legacy pools: the order is deleted anyway, as before), a recycled pool
  // kept off the market (securing our admin failed), a note.
  return {
    ...(cancelled.notCancelled?.length ? { notCancelled: cancelled.notCancelled } : {}),
    ...(cancelled.poolsNotAvailable?.length ? { poolsNotAvailable: cancelled.poolsNotAvailable } : {}),
    ...(cancelled.notes?.length ? { notes: cancelled.notes } : {}),
  };
}

/** How long a deletion refused only because a pool was busy waits before the one retry. */
const BUSY_RETRY_MS = 5 * 60_000;

/**
 * A deletion that could not finish.
 *
 * Refused only because another job held a pool (CancelIncompleteError.busyOnly), on the
 * automatic run, for the first time: that clears up by itself, so the deletion is tried
 * once more by the next billing run (scheduledDeleteAt a few minutes on; the order stays
 * as it is) and that is journaled (order.lifecycle_delete_deferred).
 *
 * Otherwise the automatic retries stop (the billing worker would otherwise suspend and
 * try again every 5 minutes for ever) and staff are told once: the order becomes
 * 'pending_delete' with no deletion scheduled (it stays under Billing > Suspended
 * accounts, which shows why: lifecycleDeleteStops), and one critical audit entry
 * (order.lifecycle_delete_failed) says what failed. Staff deal with that, then press
 * Delete now.
 */
async function stopLifecycleDelete(
  order: { id: string; orderNumber: string; status: string; paymentMethod: string },
  opts: { actorEmail?: string; actorId?: string },
  err: unknown,
) {
  const reason = (err as Error)?.message ?? String(err);
  const automatic = !opts.actorEmail && !opts.actorId;
  if (automatic && err instanceof CancelIncompleteError && err.busyOnly) {
    const deferredBefore = await prisma.auditLog.findFirst({
      where: { targetId: order.id, eventType: "order.lifecycle_delete_deferred", createdAt: { gte: new Date(Date.now() - 24 * 3600_000) } },
      select: { id: true },
    });
    if (!deferredBefore) {
      const retryAt = new Date(Date.now() + BUSY_RETRY_MS);
      const kept = await prisma.order.updateMany({
        where: { id: order.id, status: { notIn: CLOSED_ORDER_STATUSES } },
        data: { scheduledDeleteAt: retryAt },
      });
      if (kept.count === 0) return;
      await writeAudit({
        eventType: "order.lifecycle_delete_deferred",
        actorType: "system",
        targetType: "order",
        targetId: order.id,
        targetLabel: order.orderNumber,
        severity: "warning",
        payload: {
          paymentMethod: order.paymentMethod,
          error: reason.slice(0, 2000),
          next: `Another job was working on a pool of this order; the automatic deletion is tried once more at ${retryAt.toISOString()}.`,
        },
      });
      logger.warn({ orderId: order.id }, "lifecycle delete met a busy pool; tried once more shortly");
      return;
    }
  }
  const stopped = await prisma.order.updateMany({
    where: { id: order.id, status: { notIn: CLOSED_ORDER_STATUSES } },
    data: { status: "pending_delete", scheduledDeleteAt: null, scheduledSuspendAt: null },
  });
  // An order cancelled or deleted meanwhile has nothing left to stop.
  if (stopped.count === 0) return;
  await writeAudit({
    eventType: "order.lifecycle_delete_failed",
    actorType: opts.actorEmail ? "staff" : "system",
    actorEmail: opts.actorEmail,
    actorId: opts.actorId,
    targetType: "order",
    targetId: order.id,
    targetLabel: order.orderNumber,
    severity: "critical",
    payload: {
      paymentMethod: order.paymentMethod,
      statusBefore: order.status,
      error: reason.slice(0, 2000),
      next:
        "Not deleted, and not retried on its own: the order is 'pending_delete' under Billing > Suspended accounts. Deal with what the error names, then press Delete now there (or Reactivate if the client paid).",
    },
  });
  logger.error({ err, orderId: order.id }, "lifecycle delete could not finish; automatic retries stopped");
}

/** Why a deletion stopped (an order 'pending_delete' with no deletion scheduled), for the Suspended list. */
export interface LifecycleDeleteStop {
  at: Date;
  reason: string;
}

/**
 * For orders whose deletion stopped ('pending_delete' with no deletion scheduled): when
 * and why, from their newest order.lifecycle_delete_failed audit entry. Orders without one
 * are left out.
 */
export async function lifecycleDeleteStops(
  orders: Array<{ id: string; status: string; scheduledDeleteAt: Date | null }>,
): Promise<Map<string, LifecycleDeleteStop>> {
  const ids = orders.filter((o) => o.status === "pending_delete" && !o.scheduledDeleteAt).map((o) => o.id);
  const out = new Map<string, LifecycleDeleteStop>();
  if (ids.length === 0) return out;
  const rows = await prisma.auditLog.findMany({
    where: { targetType: "order", targetId: { in: ids }, eventType: "order.lifecycle_delete_failed" },
    orderBy: { createdAt: "desc" },
    select: { targetId: true, createdAt: true, payload: true },
  });
  for (const r of rows) {
    if (!r.targetId || out.has(r.targetId)) continue;
    const error = (r.payload as { error?: unknown } | null)?.error;
    out.set(r.targetId, { at: r.createdAt, reason: typeof error === "string" && error.trim() ? error : "the deletion could not finish" });
  }
  return out;
}

/**
 * Find Stripe-paid orders whose scheduledSuspendAt has passed and suspend them.
 * Skips manual orders (those rely on staff alerts, not auto-action).
 */
export async function runDueSuspensions() {
  if (!stripeConfigured()) return { checked: 0, suspended: 0, skipped: "stripe_not_configured" };
  const now = new Date();
  const due = await prisma.order.findMany({
    where: {
      paymentMethod: "stripe",
      // only orders that really went through Stripe (a payment link exists) and
      // were not marked paid by hand
      stripePayment: { isNot: null },
      manuallyPaid: false,
      scheduledSuspendAt: { not: null, lte: now },
      status: { in: ["active", "partially_active", "pending"] },
    },
    select: { id: true, orderNumber: true },
  });

  let suspended = 0;
  for (const o of due) {
    try {
      await suspendOrder(o.id);
      suspended++;
      logger.info({ orderId: o.id, orderNumber: o.orderNumber }, "auto-suspended due order");
    } catch (err) {
      logger.error({ err, orderId: o.id }, "auto-suspend failed");
    }
  }
  return { checked: due.length, suspended };
}

/**
 * Find Stripe-paid orders whose scheduledDeleteAt has passed and delete them.
 */
export async function runDueDeletions() {
  // Never auto-delete a client while Stripe can't take their payment.
  if (!stripeConfigured()) return { checked: 0, deleted: 0, skipped: "stripe_not_configured" };
  const now = new Date();
  const due = await prisma.order.findMany({
    where: {
      paymentMethod: "stripe",
      stripePayment: { isNot: null },
      manuallyPaid: false,
      scheduledDeleteAt: { not: null, lte: now },
      status: { in: ["suspended", "pending_delete", "pending"] },
    },
    select: { id: true, orderNumber: true },
  });

  let deleted = 0;
  for (const o of due) {
    try {
      await lifecycleDeleteOrder(o.id);
      deleted++;
      logger.warn({ orderId: o.id, orderNumber: o.orderNumber }, "auto-deleted due order");
    } catch (err) {
      logger.error({ err, orderId: o.id }, "auto-delete failed");
    }
  }
  return { checked: due.length, deleted };
}

/**
 * Aggregations used by the dashboard tabs (Phase 7).
 */
export interface BillingDashboardCounts {
  pendingBills: number;
  failedPayments: number;
  suspendedAccounts: number;
}

export async function getBillingDashboardCounts(): Promise<BillingDashboardCounts> {
  const [pendingBills, failedPayments, suspendedAccounts] = await Promise.all([
    // unpaid Stripe + unpaid manual
    prisma.order.count({
      where: {
        status: { in: ["active", "partially_active", "pending"] },
        OR: [
          { paymentMethod: "stripe", stripePayment: { status: "pending" } },
          { paymentMethod: "manual", manuallyPaid: false },
        ],
      },
    }),
    prisma.stripePayment.count({
      where: { status: { in: ["past_due", "failed"] } },
    }),
    prisma.order.count({
      where: { status: { in: ["suspended", "pending_delete"] } },
    }),
  ]);
  return { pendingBills, failedPayments, suspendedAccounts };
}
