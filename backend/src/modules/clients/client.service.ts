import { prisma } from "../../lib/database.js";
import { ConflictError, NotFoundError } from "../../lib/errors.js";
import type { ClientStatus, Prisma } from "@prisma/client";

export interface ListClientsQuery {
  status?: ClientStatus;
  search?: string;
  assignedAdminId?: string;
  limit?: number;
  offset?: number;
}

export interface ClientListItemSummary {
  activeOrders: number;
  activeAccounts: number;
  mrr: number;
  currency: string | null;
  pendingPayment: number;
  failedPayment: number;
  suspended: number;
}

/**
 * Bulk-fetch per-client billing summaries for a set of clients. Returns a map
 * keyed by clientId. Used by the Clients list page to render the alert badges
 * + MRR/active counts inline without N round-trips.
 */
export async function bulkClientSummaries(
  clientIds: string[],
): Promise<Map<string, ClientListItemSummary>> {
  const summaries = new Map<string, ClientListItemSummary>();
  if (clientIds.length === 0) return summaries;

  const orders = await prisma.order.findMany({
    where: { clientId: { in: clientIds } },
    include: {
      stripePayment: { select: { status: true } },
      _count: { select: { users: { where: { status: { not: "deleted" } } } } },
    },
  });

  for (const id of clientIds) {
    summaries.set(id, {
      activeOrders: 0,
      activeAccounts: 0,
      mrr: 0,
      currency: null,
      pendingPayment: 0,
      failedPayment: 0,
      suspended: 0,
    });
  }

  for (const o of orders) {
    const s = summaries.get(o.clientId);
    if (!s) continue;

    const isActive = o.status === "active" || o.status === "partially_active";
    if (isActive) {
      s.activeOrders++;
      s.activeAccounts += o._count.users;
      if (o.costPerSeat) {
        const perSeatTotal = Number(o.costPerSeat) * o.totalSeats;
        s.mrr += o.billingCycle === "yearly" ? perSeatTotal / 12 : perSeatTotal;
      }
      if (!s.currency) s.currency = o.currency;
    }

    const isStripePending =
      o.paymentMethod === "stripe" && o.stripePayment?.status === "pending";
    const isManualUnpaid = o.paymentMethod === "manual" && !o.manuallyPaid;
    if (isActive && (isStripePending || isManualUnpaid)) {
      s.pendingPayment++;
    }

    if (
      o.paymentMethod === "stripe" &&
      o.stripePayment &&
      (o.stripePayment.status === "past_due" || o.stripePayment.status === "failed")
    ) {
      s.failedPayment++;
    }

    if (o.status === "suspended" || o.status === "pending_delete") {
      s.suspended++;
    }
  }

  // Round MRR to 2 decimals
  for (const s of summaries.values()) {
    s.mrr = Math.round(s.mrr * 100) / 100;
  }

  return summaries;
}

export async function listClients(q: ListClientsQuery = {}) {
  const limit = Math.min(q.limit ?? 50, 500);
  const offset = q.offset ?? 0;

  const where: Prisma.ClientWhereInput = {
    ...(q.status && { status: q.status }),
    ...(q.assignedAdminId && { assignedAdminId: q.assignedAdminId }),
    ...(q.search && {
      OR: [
        { fullName: { contains: q.search, mode: "insensitive" } },
        { email: { contains: q.search, mode: "insensitive" } },
        { primaryDomain: { contains: q.search, mode: "insensitive" } },
        { companyName: { contains: q.search, mode: "insensitive" } },
      ],
    }),
  };

  const [rows, total] = await Promise.all([
    prisma.client.findMany({
      where,
      include: {
        assignedAdmin: {
          select: { id: true, displayName: true, primaryEmail: true, domain: true },
        },
      },
      orderBy: { createdAt: "desc" },
      take: limit,
      skip: offset,
    }),
    prisma.client.count({ where }),
  ]);

  const summaries = await bulkClientSummaries(rows.map((c) => c.id));
  const items = rows.map((c) => ({
    ...c,
    summary:
      summaries.get(c.id) ?? {
        activeOrders: 0,
        activeAccounts: 0,
        mrr: 0,
        currency: null,
        pendingPayment: 0,
        failedPayment: 0,
        suspended: 0,
      },
  }));

  return { items, total, limit, offset };
}

export async function getClient(id: string) {
  const client = await prisma.client.findUnique({
    where: { id },
    include: {
      assignedAdmin: true,
      domains: { where: { removedAt: null } },
    },
  });
  if (!client) throw new NotFoundError("Client");
  return client;
}

/**
 * Aggregate billing/account stats for a client — used by the ClientDetail
 * "summary" card. Active orders, active user accounts, monthly MRR estimate,
 * and counts of pending/failed payments + suspended orders.
 */
export async function getClientSummary(clientId: string) {
  const client = await prisma.client.findUnique({ where: { id: clientId } });
  if (!client) throw new NotFoundError("Client");

  const orders = await prisma.order.findMany({
    where: { clientId },
    include: {
      stripePayment: true,
      _count: { select: { users: { where: { status: { not: "deleted" } } } } },
    },
  });

  const activeOrders = orders.filter(
    (o) => o.status === "active" || o.status === "partially_active",
  );

  const activeAccounts = activeOrders.reduce((sum, o) => sum + o._count.users, 0);

  // MRR: normalise yearly orders to monthly. Active orders only.
  const mrr = activeOrders.reduce((sum, o) => {
    if (!o.costPerSeat) return sum;
    const perSeat = Number(o.costPerSeat);
    const monthly = o.billingCycle === "yearly" ? (perSeat * o.totalSeats) / 12 : perSeat * o.totalSeats;
    return sum + monthly;
  }, 0);

  const pendingPayment = orders.filter(
    (o) =>
      (o.status === "active" || o.status === "pending" || o.status === "partially_active") &&
      ((o.paymentMethod === "stripe" && o.stripePayment?.status === "pending") ||
        (o.paymentMethod === "manual" && !o.manuallyPaid)),
  ).length;

  const failedPayment = orders.filter(
    (o) =>
      o.paymentMethod === "stripe" &&
      o.stripePayment &&
      (o.stripePayment.status === "past_due" || o.stripePayment.status === "failed"),
  ).length;

  const suspended = orders.filter(
    (o) => o.status === "suspended" || o.status === "pending_delete",
  ).length;

  return {
    clientId,
    totals: {
      totalOrders: orders.length,
      activeOrders: activeOrders.length,
      activeAccounts,
      mrr: Math.round(mrr * 100) / 100,
      currency: activeOrders[0]?.currency ?? "USD",
    },
    alerts: {
      pendingPayment,
      failedPayment,
      suspended,
    },
  };
}

export async function getClientByDomain(domain: string) {
  const lower = domain.toLowerCase();
  const clientDomain = await prisma.clientDomain.findFirst({
    where: { domain: lower, removedAt: null },
    include: {
      client: true,
      adminAccount: {
        select: { id: true, displayName: true, primaryEmail: true, domain: true, impersonationEmail: true },
      },
    },
  });
  if (!clientDomain) throw new NotFoundError(`Domain ${domain}`);
  return clientDomain;
}

export interface UpdateClientInput {
  fullName?: string;
  companyName?: string;
  phone?: string;
  notes?: string;
}

export async function updateClient(id: string, input: UpdateClientInput) {
  try {
    return await prisma.client.update({
      where: { id },
      data: input,
    });
  } catch {
    throw new NotFoundError("Client");
  }
}

export async function ensureClientCanBeProvisioned(
  email: string,
  domain: string,
): Promise<void> {
  const existingByEmail = await prisma.client.findUnique({
    where: { email: email.toLowerCase() },
  });
  if (existingByEmail) {
    throw new ConflictError(`Client email ${email} already exists`);
  }
  const existingByDomain = await prisma.clientDomain.findFirst({
    where: { domain: domain.toLowerCase(), removedAt: null },
  });
  if (existingByDomain) {
    throw new ConflictError(`Domain ${domain} is already registered`);
  }
}

export interface DeleteClientResult {
  ok: boolean;
  activeOrders: number;
  activeUsers: number;
  message: string;
}

/**
 * Soft-delete a client by setting status to 'cancelled'. Refuses if there
 * are still active orders or active users — staff must cancel those first.
 * `force=true` overrides the safety check and just marks the client cancelled
 * without touching Google.
 */
export async function softDeleteClient(
  id: string,
  force = false,
): Promise<DeleteClientResult> {
  const client = await prisma.client.findUnique({
    where: { id },
    select: { id: true, fullName: true, status: true },
  });
  if (!client) throw new NotFoundError("Client");
  if (client.status === "cancelled") {
    return { ok: false, activeOrders: 0, activeUsers: 0, message: "Already cancelled" };
  }

  const [activeOrders, activeUsers] = await Promise.all([
    prisma.order.count({
      where: {
        clientId: id,
        status: { in: ["pending", "provisioning", "active", "partially_active"] },
      },
    }),
    prisma.orderUser.count({
      where: {
        order: { clientId: id },
        status: { in: ["pending", "active"] },
      },
    }),
  ]);

  if ((activeOrders > 0 || activeUsers > 0) && !force) {
    return {
      ok: false,
      activeOrders,
      activeUsers,
      message: `Client has ${activeOrders} active order(s) and ${activeUsers} active user(s). Cancel them first, or pass force=true to mark client cancelled without touching Google.`,
    };
  }

  await prisma.client.update({
    where: { id },
    data: { status: "cancelled", cancelledAt: new Date() },
  });

  return {
    ok: true,
    activeOrders,
    activeUsers,
    message: `Client "${client.fullName}" marked as cancelled.`,
  };
}
