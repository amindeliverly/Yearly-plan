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

  const [items, total] = await Promise.all([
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
