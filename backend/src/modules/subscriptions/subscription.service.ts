import { prisma } from "../../lib/database.js";
import { NotFoundError } from "../../lib/errors.js";
import type { EntityType, BillingCycle, SubscriptionStatus } from "@prisma/client";

export interface CreateSubscriptionInput {
  entityType: EntityType;
  entityId: string;
  subscriptionType: string;
  skuId?: string;
  seatsPurchased: number;
  billingCycle?: BillingCycle;
  startDate: Date;
  endDate: Date;
  costPerSeat?: number;
  currency?: string;
  autoRenew?: boolean;
  notes?: string;
}

export async function createSubscription(input: CreateSubscriptionInput) {
  return prisma.subscription.create({
    data: {
      ...input,
      renewalDate: input.endDate,
      billingCycle: input.billingCycle ?? "yearly",
      currency: input.currency ?? "USD",
      autoRenew: input.autoRenew ?? true,
    },
  });
}

export interface ListSubscriptionsQuery {
  entityType?: EntityType;
  entityId?: string;
  status?: SubscriptionStatus;
  upcomingDays?: number;
  limit?: number;
  offset?: number;
}

export async function listSubscriptions(q: ListSubscriptionsQuery = {}) {
  const limit = Math.min(q.limit ?? 50, 500);
  const offset = q.offset ?? 0;

  const where = {
    ...(q.entityType && { entityType: q.entityType }),
    ...(q.entityId && { entityId: q.entityId }),
    ...(q.status && { status: q.status }),
    ...(q.upcomingDays && {
      renewalDate: {
        gte: new Date(),
        lte: new Date(Date.now() + q.upcomingDays * 86400 * 1000),
      },
      status: q.status ?? "active",
    }),
  };

  const [items, total] = await Promise.all([
    prisma.subscription.findMany({
      where,
      orderBy: { renewalDate: "asc" },
      take: limit,
      skip: offset,
    }),
    prisma.subscription.count({ where }),
  ]);

  return { items, total, limit, offset };
}

export async function renewSubscription(id: string) {
  const sub = await prisma.subscription.findUnique({ where: { id } });
  if (!sub) throw new NotFoundError("Subscription");

  const newEnd = new Date(sub.endDate);
  if (sub.billingCycle === "yearly") {
    newEnd.setFullYear(newEnd.getFullYear() + 1);
  } else {
    newEnd.setMonth(newEnd.getMonth() + 1);
  }

  return prisma.subscription.update({
    where: { id },
    data: {
      startDate: sub.endDate,
      endDate: newEnd,
      renewalDate: newEnd,
      status: "active",
    },
  });
}

export async function getUpcomingRenewals(days: number) {
  return prisma.subscription.findMany({
    where: {
      status: "active",
      renewalDate: {
        gte: new Date(),
        lte: new Date(Date.now() + days * 86400 * 1000),
      },
    },
    orderBy: { renewalDate: "asc" },
  });
}
