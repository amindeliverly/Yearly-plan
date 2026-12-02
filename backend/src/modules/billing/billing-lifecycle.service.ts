import { prisma } from "../../lib/database.js";
import { config } from "../../lib/config.js";
import { logger } from "../../lib/logger.js";
import { NotFoundError, AppError } from "../../lib/errors.js";
import { writeAudit } from "../audit/audit.service.js";
import { cancelOrder } from "../orders/orderCancellation.service.js";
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

/**
 * Final deletion — actually cancels users + domains in Google via the existing
 * cancellation flow, then marks the order as deleted.
 */
export async function lifecycleDeleteOrder(
  orderId: string,
  opts: { actorEmail?: string; actorId?: string } = {},
) {
  const order = await prisma.order.findUnique({ where: { id: orderId } });
  if (!order) throw new NotFoundError("Order");

  // Run the same cancellation flow as a manual cancel — kills users + domains
  // in Google, then marks the order cancelled.
  await cancelOrder(orderId, {
    actorId: opts.actorId,
    actorEmail: opts.actorEmail,
  });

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
