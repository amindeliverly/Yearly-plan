import Stripe from "stripe";
import type { Prisma } from "@prisma/client";
import { prisma } from "../../lib/database.js";
import { NotFoundError, AppError } from "../../lib/errors.js";
import { logger } from "../../lib/logger.js";
import { getStripe } from "./stripe.client.js";
import {
  clearLifecycleTimers,
  scheduleStripeRenewalFailure,
} from "./billing-lifecycle.service.js";

/**
 * Build or refresh the Stripe payment link for an order.
 * Creates customer + product + price + payment-link if they don't exist yet.
 * For yearly: subscription with year interval. For monthly: subscription monthly.
 *
 * Re-callable: if the price/seat or seat count changes, we mint a new product+price
 * and a fresh payment link (the old one stays valid until manually deactivated).
 */
export async function createOrRefreshPaymentLink(orderId: string) {
  const stripe = getStripe();

  const order = await prisma.order.findUnique({
    where: { id: orderId },
    include: { client: true, stripePayment: true },
  });
  if (!order) throw new NotFoundError("Order");
  if (order.paymentMethod !== "stripe") {
    throw new AppError(400, "ORDER_NOT_STRIPE", "Order is not Stripe-billed");
  }
  if (!order.costPerSeat) {
    throw new AppError(400, "MISSING_COST", "Order has no cost per seat");
  }

  const amountCents = Math.round(Number(order.costPerSeat) * order.totalSeats * 100);
  const currency = (order.currency || "USD").toLowerCase();
  const interval: "month" | "year" =
    order.billingCycle === "yearly" ? "year" : "month";

  // Reuse customer if we have one
  let customerId = order.stripePayment?.stripeCustomerId ?? null;
  if (!customerId) {
    const customer = await stripe.customers.create({
      email: order.client.email,
      name: order.client.fullName,
      ...(order.client.companyName && {
        description: `Company: ${order.client.companyName}`,
      }),
      metadata: {
        orderId: order.id,
        orderNumber: order.orderNumber,
        clientId: order.client.id,
      },
    });
    customerId = customer.id;
  }

  // Always create a fresh product + price + link (Stripe doesn't allow editing
  // a recurring price). Old links stay valid for clients who haven't paid yet.
  const product = await stripe.products.create({
    name: `${order.subscriptionType} — ${order.orderNumber}`,
    metadata: { orderId: order.id, orderNumber: order.orderNumber },
  });

  const price = await stripe.prices.create({
    product: product.id,
    unit_amount: amountCents,
    currency,
    recurring: { interval },
    metadata: { orderId: order.id, orderNumber: order.orderNumber },
  });

  const paymentLink = await stripe.paymentLinks.create({
    line_items: [{ price: price.id, quantity: 1 }],
    metadata: {
      orderId: order.id,
      orderNumber: order.orderNumber,
      clientId: order.client.id,
      customerId,
    },
    after_completion: { type: "hosted_confirmation" },
  });

  const saved = await prisma.stripePayment.upsert({
    where: { orderId: order.id },
    create: {
      orderId: order.id,
      stripeCustomerId: customerId,
      stripeProductId: product.id,
      stripePriceId: price.id,
      stripePaymentLinkId: paymentLink.id,
      stripePaymentLinkUrl: paymentLink.url,
      status: "pending",
    },
    update: {
      stripeProductId: product.id,
      stripePriceId: price.id,
      stripePaymentLinkId: paymentLink.id,
      stripePaymentLinkUrl: paymentLink.url,
    },
  });

  return saved;
}

/**
 * Process a Stripe webhook event. Idempotent: stores the event by stripeId
 * and skips if already processed.
 */
export async function processWebhookEvent(event: any) {
  const existing = await prisma.stripeWebhookEvent.findUnique({
    where: { stripeId: event.id },
  });
  if (existing?.processedAt) {
    logger.info({ eventId: event.id, type: event.type }, "stripe webhook already processed");
    return { skipped: true };
  }

  const payloadJson = event as unknown as Prisma.InputJsonValue;
  await prisma.stripeWebhookEvent.upsert({
    where: { stripeId: event.id },
    create: {
      stripeId: event.id,
      eventType: event.type,
      payload: payloadJson,
    },
    update: { payload: payloadJson },
  });

  try {
    await dispatch(event);
    await prisma.stripeWebhookEvent.update({
      where: { stripeId: event.id },
      data: { processedAt: new Date() },
    });
    return { processed: true };
  } catch (err) {
    const message = (err as Error).message;
    await prisma.stripeWebhookEvent.update({
      where: { stripeId: event.id },
      data: { errorMessage: message },
    });
    throw err;
  }
}

async function dispatch(event: any) {
  switch (event.type) {
    case "checkout.session.completed":
      await handleCheckoutCompleted(event.data.object as any);
      break;

    case "customer.subscription.created":
    case "customer.subscription.updated":
      await handleSubscriptionChanged(event.data.object as any);
      break;

    case "invoice.paid":
      await handleInvoicePaid(event.data.object as any);
      break;

    case "invoice.payment_failed":
      await handleInvoicePaymentFailed(event.data.object as any);
      break;

    case "customer.subscription.deleted":
      await handleSubscriptionDeleted(event.data.object as any);
      break;

    default:
      logger.debug({ type: event.type }, "stripe webhook event ignored");
  }
}

async function findPaymentByOrderId(orderId: string | null | undefined) {
  if (!orderId) return null;
  return prisma.stripePayment.findUnique({ where: { orderId } });
}

async function findPaymentBySubscriptionId(subscriptionId: string | null | undefined) {
  if (!subscriptionId) return null;
  return prisma.stripePayment.findFirst({
    where: { stripeSubscriptionId: subscriptionId },
  });
}

async function handleCheckoutCompleted(session: any) {
  const orderId =
    session.metadata?.orderId ??
    (typeof session.payment_link === "string" ? undefined : session.payment_link?.metadata?.orderId);
  const payment = await findPaymentByOrderId(orderId);
  if (!payment) {
    logger.warn({ sessionId: session.id, orderId }, "checkout.session.completed: no matching payment row");
    return;
  }
  const subscriptionId =
    typeof session.subscription === "string" ? session.subscription : session.subscription?.id;
  await prisma.stripePayment.update({
    where: { id: payment.id },
    data: {
      stripeSubscriptionId: subscriptionId ?? payment.stripeSubscriptionId,
      status: "paid",
      lastPaidAt: new Date(),
    },
  });
  await reactivateOrderIfSuspended(payment.orderId);
}

async function handleSubscriptionChanged(sub: any) {
  // Carry the orderId via subscription metadata if we set it
  const orderId =
    sub.metadata?.orderId ??
    (typeof sub.customer === "string"
      ? undefined
      : (sub.customer as any).metadata?.orderId);
  let payment = await findPaymentByOrderId(orderId);
  if (!payment) payment = await findPaymentBySubscriptionId(sub.id);
  if (!payment) return;
  await prisma.stripePayment.update({
    where: { id: payment.id },
    data: {
      stripeSubscriptionId: sub.id,
      status: sub.status === "active" || sub.status === "trialing" ? "paid" : payment.status,
    },
  });
}

async function handleInvoicePaid(invoice: any) {
  const subscriptionId =
    typeof invoice.subscription === "string"
      ? invoice.subscription
      : invoice.subscription?.id;
  const payment = await findPaymentBySubscriptionId(subscriptionId);
  if (!payment) return;
  await prisma.stripePayment.update({
    where: { id: payment.id },
    data: {
      stripeInvoiceId: invoice.id,
      status: "paid",
      lastPaidAt: new Date(),
      lastFailedAt: null,
      failureReason: null,
    },
  });
  await reactivateOrderIfSuspended(payment.orderId);
}

async function handleInvoicePaymentFailed(invoice: any) {
  const subscriptionId =
    typeof invoice.subscription === "string"
      ? invoice.subscription
      : invoice.subscription?.id;
  const payment = await findPaymentBySubscriptionId(subscriptionId);
  if (!payment) return;
  await prisma.stripePayment.update({
    where: { id: payment.id },
    data: {
      stripeInvoiceId: invoice.id,
      status: "past_due",
      lastFailedAt: new Date(),
      failureReason: invoice.last_finalization_error?.message ?? "Payment failed",
    },
  });
  // Schedule renewal-failure lifecycle timers (suspend in 3 days, delete in 7).
  await scheduleStripeRenewalFailure(payment.orderId);
  logger.warn(
    { orderId: payment.orderId },
    "invoice payment failed — renewal lifecycle timers scheduled",
  );
}

async function handleSubscriptionDeleted(sub: any) {
  const payment = await findPaymentBySubscriptionId(sub.id);
  if (!payment) return;
  await prisma.stripePayment.update({
    where: { id: payment.id },
    data: { status: "cancelled" },
  });
}

/**
 * If a Stripe order is in `suspended` or `pending_delete` state and gets paid,
 * reactivate it: clear the scheduled timers and set status back to active.
 * Delegates to the lifecycle service so behaviour stays consistent with the
 * cron-driven path.
 */
async function reactivateOrderIfSuspended(orderId: string) {
  await clearLifecycleTimers(orderId);
}
