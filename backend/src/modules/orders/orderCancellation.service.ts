import { prisma } from "../../lib/database.js";
import { callGoogleApi, skuFor } from "../../lib/googleApiClient.js";
import { NotFoundError, ConflictError } from "../../lib/errors.js";
import { logger } from "../../lib/logger.js";
import { writeAudit } from "../audit/audit.service.js";
import { refreshOrderStatus } from "./orderProvisioningEngine.js";

interface ActorInfo {
  actorId?: string;
  actorEmail?: string;
}

/**
 * Cancel a single user — revoke their license + delete their Google account.
 * Other users in the same domain stay active.
 */
export async function cancelOrderUser(orderUserId: string, actor: ActorInfo = {}) {
  const u = await prisma.orderUser.findUnique({
    where: { id: orderUserId },
    include: { adminAccount: true, order: true, orderDomain: true },
  });
  if (!u) throw new NotFoundError("OrderUser");
  if (u.status === "deleted") {
    throw new ConflictError("User already cancelled");
  }
  if (!u.adminAccount) {
    throw new Error("User has no admin pool — cannot cancel via API");
  }

  const impersonationEmail = u.adminAccount.impersonationEmail;
  const sku = skuFor(u.adminAccount);
  const errors: string[] = [];

  // 1. Revoke license
  try {
    await callGoogleApi(impersonationEmail, async ({ licensing }) => {
      await licensing.licenseAssignments.delete({
        productId: sku.productId,
        skuId: sku.skuId,
        userId: u.email,
      });
    });
  } catch (err) {
    const e = err as { code?: number; status?: number; message?: string };
    const status = e.code ?? e.status;
    if (status !== 404) errors.push(`license revoke: ${e.message}`);
  }

  // 2. Delete user
  try {
    await callGoogleApi(impersonationEmail, async ({ directory }) => {
      await directory.users.delete({ userKey: u.email });
    });
  } catch (err) {
    const e = err as { code?: number; status?: number; message?: string };
    const status = e.code ?? e.status;
    if (status !== 404) errors.push(`user delete: ${e.message}`);
  }

  await prisma.orderUser.update({
    where: { id: u.id },
    data: {
      status: "deleted",
      deletedAt: new Date(),
      errorMessage: errors.length > 0 ? errors.join("; ") : null,
    },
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

  // Refresh domain & order status
  await refreshDomainStatusFromUsers(u.orderDomainId);
  await refreshOrderStatus(u.orderId);

  return { ok: errors.length === 0, errors };
}

/**
 * Cancel a whole domain — delete all users + remove domain from admin pool.
 */
export async function cancelOrderDomain(orderDomainId: string, actor: ActorInfo = {}) {
  const od = await prisma.orderDomain.findUnique({
    where: { id: orderDomainId },
    include: { adminAccount: true, users: true, order: true },
  });
  if (!od) throw new NotFoundError("OrderDomain");
  if (od.status === "cancelled") {
    throw new ConflictError("Domain already cancelled");
  }
  if (!od.adminAccount) {
    throw new Error("Domain has no admin pool — cannot cancel via API");
  }

  // Cancel each active user in this domain
  const activeUsers = od.users.filter((u) => u.status !== "deleted");
  for (const u of activeUsers) {
    await cancelOrderUser(u.id, actor).catch((e) =>
      logger.warn({ err: e, userId: u.id }, "user cancel failed during domain cancel"),
    );
  }

  // Remove domain from admin pool (don't fail if it doesn't exist)
  const impersonationEmail = od.adminAccount.impersonationEmail;
  try {
    await callGoogleApi(impersonationEmail, async ({ directory }) => {
      await directory.domains.delete({
        customer: od.adminAccount!.customerId ?? "my_customer",
        domainName: od.domain,
      });
    });
  } catch (err) {
    const e = err as { code?: number; status?: number; message?: string };
    const status = e.code ?? e.status;
    if (status !== 404) {
      logger.warn({ err, domain: od.domain }, "domain delete from admin failed");
    }
  }

  await prisma.orderDomain.update({
    where: { id: od.id },
    data: { status: "cancelled", removedAt: new Date() },
  });

  await writeAudit({
    eventType: "order_domain.cancelled",
    actorType: "staff",
    actorId: actor.actorId,
    actorEmail: actor.actorEmail,
    targetType: "order_domain",
    targetId: od.id,
    targetLabel: od.domain,
    adminAccountId: od.adminAccountId,
    payload: { orderId: od.orderId, usersCancelled: activeUsers.length },
  });

  await refreshOrderStatus(od.orderId);

  return { ok: true, usersCancelled: activeUsers.length };
}

/**
 * Cancel a full order — every domain + every user.
 */
export async function cancelOrder(orderId: string, actor: ActorInfo = {}) {
  const order = await prisma.order.findUnique({
    where: { id: orderId },
    include: { domains: { where: { status: { not: "cancelled" } } } },
  });
  if (!order) throw new NotFoundError("Order");
  if (order.status === "cancelled") {
    throw new ConflictError("Order already cancelled");
  }

  for (const od of order.domains) {
    await cancelOrderDomain(od.id, actor).catch((e) =>
      logger.warn({ err: e, domainId: od.id }, "domain cancel failed during order cancel"),
    );
  }

  await prisma.order.update({
    where: { id: orderId },
    data: { status: "cancelled" },
  });

  await writeAudit({
    eventType: "order.cancelled",
    actorType: "staff",
    actorId: actor.actorId,
    actorEmail: actor.actorEmail,
    targetType: "order",
    targetId: orderId,
    targetLabel: order.orderNumber,
    payload: { domainsCancelled: order.domains.length },
  });

  return { ok: true, domainsCancelled: order.domains.length };
}

async function refreshDomainStatusFromUsers(orderDomainId: string) {
  const users = await prisma.orderUser.findMany({
    where: { orderDomainId },
    select: { status: true },
  });
  if (users.length === 0) return;
  const allDeleted = users.every((u) => u.status === "deleted");
  if (allDeleted) {
    await prisma.orderDomain.update({
      where: { id: orderDomainId },
      data: { status: "cancelled" },
    });
  }
}
