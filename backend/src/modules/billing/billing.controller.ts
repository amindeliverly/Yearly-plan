import type { Request, Response } from "express";
import { z } from "zod";
import { prisma } from "../../lib/database.js";
import { NotFoundError, AppError } from "../../lib/errors.js";
import { writeAudit } from "../audit/audit.service.js";
import { logger } from "../../lib/logger.js";
import { config } from "../../lib/config.js";
import { createOrRefreshPaymentLink, processWebhookEvent } from "./stripe.service.js";
import { getStripe, stripeConfigured } from "./stripe.client.js";
import {
  getBillingDashboardCounts,
  lifecycleDeleteOrder,
  lifecycleDeleteStops,
  reactivateOrder,
  suspendOrder,
} from "./billing-lifecycle.service.js";

export async function getOrderPaymentController(req: Request, res: Response): Promise<void> {
  const orderId = req.params.orderId!;
  const order = await prisma.order.findUnique({
    where: { id: orderId },
    include: { stripePayment: true },
  });
  if (!order) throw new NotFoundError("Order");

  res.json({
    orderId: order.id,
    orderNumber: order.orderNumber,
    paymentMethod: order.paymentMethod,
    totalSeats: order.totalSeats,
    costPerSeat: order.costPerSeat,
    currency: order.currency,
    totalAmount:
      order.costPerSeat ? Number(order.costPerSeat) * order.totalSeats : null,
    billingCycle: order.billingCycle,
    manualPaymentGateway: order.manualPaymentGateway,
    manualBillingInfo: order.manualBillingInfo,
    manuallyPaid: order.manuallyPaid,
    manuallyPaidAt: order.manuallyPaidAt,
    suspendedAt: order.suspendedAt,
    scheduledSuspendAt: order.scheduledSuspendAt,
    scheduledDeleteAt: order.scheduledDeleteAt,
    stripe: order.stripePayment,
    stripeConfigured: stripeConfigured(),
  });
}

export async function createOrRefreshPaymentLinkController(
  req: Request,
  res: Response,
): Promise<void> {
  const orderId = req.params.orderId!;
  const payment = await createOrRefreshPaymentLink(orderId);
  await writeAudit({
    eventType: "billing.stripe_link_created",
    actorType: "staff",
    actorId: req.user?.sub,
    actorEmail: req.user?.email,
    targetType: "order",
    targetId: orderId,
    payload: {
      stripeProductId: payment.stripeProductId,
      stripePriceId: payment.stripePriceId,
    },
    ip: req.ip,
  });
  res.json(payment);
}

const markPaidSchema = z.object({
  manuallyPaid: z.boolean(),
});

export async function markManuallyPaidController(req: Request, res: Response): Promise<void> {
  const orderId = req.params.orderId!;
  const { manuallyPaid } = markPaidSchema.parse(req.body);

  const order = await prisma.order.findUnique({ where: { id: orderId } });
  if (!order) throw new NotFoundError("Order");
  if (order.paymentMethod !== "manual") {
    throw new AppError(400, "ORDER_NOT_MANUAL", "Order is not manually billed");
  }

  const updated = await prisma.order.update({
    where: { id: orderId },
    data: {
      manuallyPaid,
      manuallyPaidAt: manuallyPaid ? new Date() : null,
      // Mark-paid clears suspension scheduling, but does NOT auto-restore Google state.
      // Staff has to click Reactivate explicitly (per the manual-billing spec).
      ...(manuallyPaid && {
        scheduledSuspendAt: null,
        scheduledDeleteAt: null,
      }),
    },
  });

  await writeAudit({
    eventType: manuallyPaid ? "billing.manual_marked_paid" : "billing.manual_unmarked_paid",
    actorType: "staff",
    actorId: req.user?.sub,
    actorEmail: req.user?.email,
    targetType: "order",
    targetId: orderId,
    targetLabel: order.orderNumber,
    severity: "info",
    ip: req.ip,
  });

  res.json(updated);
}

export async function suspendOrderController(req: Request, res: Response): Promise<void> {
  const orderId = req.params.orderId!;
  await suspendOrder(orderId, { actorEmail: req.user?.email });
  await writeAudit({
    eventType: "billing.manual_suspend",
    actorType: "staff",
    actorId: req.user?.sub,
    actorEmail: req.user?.email,
    targetType: "order",
    targetId: orderId,
    severity: "warning",
    ip: req.ip,
  });
  res.json({ ok: true });
}

export async function reactivateOrderController(req: Request, res: Response): Promise<void> {
  const orderId = req.params.orderId!;
  await reactivateOrder(orderId, { actorEmail: req.user?.email });
  await writeAudit({
    eventType: "billing.reactivate",
    actorType: "staff",
    actorId: req.user?.sub,
    actorEmail: req.user?.email,
    targetType: "order",
    targetId: orderId,
    severity: "info",
    ip: req.ip,
  });
  res.json({ ok: true });
}

export async function lifecycleDeleteOrderController(
  req: Request,
  res: Response,
): Promise<void> {
  const orderId = req.params.orderId!;
  const result = await lifecycleDeleteOrder(orderId, {
    actorEmail: req.user?.email,
    actorId: req.user?.sub,
  });
  res.json({ ok: true, ...result });
}

export async function billingDashboardCountsController(
  _req: Request,
  res: Response,
): Promise<void> {
  const counts = await getBillingDashboardCounts();
  res.json(counts);
}

const orderInclude = {
  client: { select: { id: true, fullName: true, email: true, companyName: true } },
  stripePayment: true,
  _count: { select: { users: true, domains: true } },
} as const;

export async function listPendingBillsController(
  _req: Request,
  res: Response,
): Promise<void> {
  const items = await prisma.order.findMany({
    where: {
      status: { in: ["active", "partially_active", "pending"] },
      OR: [
        { paymentMethod: "stripe", stripePayment: { status: "pending" } },
        { paymentMethod: "manual", manuallyPaid: false },
      ],
    },
    include: orderInclude,
    orderBy: { createdAt: "desc" },
    take: 200,
  });
  res.json({ items });
}

export async function listFailedPaymentsController(
  _req: Request,
  res: Response,
): Promise<void> {
  const items = await prisma.order.findMany({
    where: {
      paymentMethod: "stripe",
      stripePayment: { status: { in: ["past_due", "failed"] } },
    },
    include: orderInclude,
    orderBy: { updatedAt: "desc" },
    take: 200,
  });
  res.json({ items });
}

export async function listSuspendedAccountsController(
  _req: Request,
  res: Response,
): Promise<void> {
  const orders = await prisma.order.findMany({
    where: { status: { in: ["suspended", "pending_delete"] } },
    include: orderInclude,
    orderBy: { suspendedAt: "desc" },
    take: 200,
  });
  // a deletion that stopped (nothing retries it): when and why, so the row says it
  const stops = await lifecycleDeleteStops(orders);
  const items = orders.map((o) => ({ ...o, deleteStopped: stops.get(o.id) ?? null }));
  res.json({ items });
}

/**
 * Stripe webhook receiver. Express must be configured to capture the raw body
 * for this route (see app.ts).
 */
export async function stripeWebhookController(req: Request, res: Response): Promise<void> {
  if (!stripeConfigured()) {
    res.status(503).json({ error: "STRIPE_NOT_CONFIGURED" });
    return;
  }
  if (!config.STRIPE_WEBHOOK_SECRET) {
    res.status(503).json({ error: "STRIPE_WEBHOOK_SECRET_MISSING" });
    return;
  }
  const stripe = getStripe();
  const signature = req.headers["stripe-signature"];
  if (!signature || typeof signature !== "string") {
    res.status(400).json({ error: "MISSING_SIGNATURE" });
    return;
  }
  let event;
  try {
    event = stripe.webhooks.constructEvent(
      req.body as Buffer,
      signature,
      config.STRIPE_WEBHOOK_SECRET,
    );
  } catch (err) {
    logger.warn({ err: (err as Error).message }, "stripe webhook signature verification failed");
    res.status(400).json({ error: "INVALID_SIGNATURE" });
    return;
  }
  try {
    const result = await processWebhookEvent(event);
    res.json({ received: true, ...result });
  } catch (err) {
    logger.error({ err, eventId: event.id, eventType: event.type }, "stripe webhook processing failed");
    res.status(500).json({ error: "PROCESSING_FAILED" });
  }
}
