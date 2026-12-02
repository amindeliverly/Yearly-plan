import { prisma } from "../../lib/database.js";
import { callGoogleApi, skuFor } from "../../lib/googleApiClient.js";
import { NotFoundError, ConflictError } from "../../lib/errors.js";
import { logger } from "../../lib/logger.js";
import { writeAudit } from "../audit/audit.service.js";
import { refreshOrderStatus } from "./orderProvisioningEngine.js";
import { recordPoolEvent } from "../admins/poolEvent.service.js";
import {
  markPoolIdleIfEmpty,
  isPoolEmpty,
  isDomainPrimaryStrict,
  purgeDomainUsers,
  resolveSystemSubdomain,
} from "../admins/adminRotation.service.js";
import { googleStatus, isOperatorEmail, operatorOnSubdomain } from "../admins/poolOperator.js";
import { createMigrationRun, enqueueMigrationTask } from "../migrations/migration.service.js";
import { checkZone, removeGoogleVerificationTxt } from "../../lib/cloudflare.js";

interface ActorInfo {
  actorId?: string;
  actorEmail?: string;
}

/**
 * Cancel a single user — revoke their license + delete their Google account.
 * Other users in the same domain stay active. The pool's operator admin can never be
 * cancelled: the system manages the pool through it.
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
  if (isOperatorEmail(u.adminAccount, u.email)) {
    throw new ConflictError(
      "This user is the pool's operator admin. The system manages the pool through it, so it can't be cancelled.",
    );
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
    if (googleStatus(err) !== 404) errors.push(`license revoke: ${(err as Error).message}`);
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
  await refreshOrderStatus(u.orderId);

  return { ok: errors.length === 0, errors };
}

/**
 * Cancel a whole domain: delete every user on it (the ones we created and any the
 * client created), then remove the domain from the pool. Our operator admin is never
 * deleted.
 *
 * If the domain is the workspace's PRIMARY (the first client of a pool, whose own
 * domain is the primary), Google will not let it be deleted until the primary is
 * moved to the pool's permanent system sub-domain. That swap is async + browser-
 * driven, so instead of doing it inline this ENQUEUES a MigrationTask (grouped in
 * a MigrationRun) and parks the domain in `cancelling`. The migration runner does
 * the swap + operator-admin move + the actual domain removal, with full per-step
 * observability. Every later client's domain is secondary and is removed immediately.
 *
 * `opts.migrationRunId` attaches the task to an existing run (project-wide cancel).
 */
export async function cancelOrderDomain(
  orderDomainId: string,
  actor: ActorInfo = {},
  opts: { migrationRunId?: string } = {},
) {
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
  const admin = od.adminAccount;

  // A queued primary-domain recycle finishes this cancel by itself.
  if (od.status === "cancelling") {
    const activeTask = await prisma.migrationTask.findFirst({
      where: { orderDomainId: od.id, status: { in: ["pending", "running", "waiting"] } },
      select: { id: true },
    });
    if (activeTask) {
      throw new ConflictError("This domain's recycle is already running. Follow it on the Migrations page.");
    }
  }

  // Pick the path before deleting anything. A primary domain needs the sub-domain swap,
  // so without a System Domain refuse now instead of deleting the client's users and
  // then failing in the migration.
  const isPrimary = await isDomainPrimaryStrict(admin, od.domain);
  if (isPrimary) {
    const sub = await resolveSystemSubdomain(admin);
    if (!sub) {
      throw new ConflictError(
        `${od.domain} is this pool's primary domain, so it has to be swapped to the pool's system sub-domain before removal. Add an active System Domain whose DNS is live in the Cloudflare account saved in Settings first.`,
      );
    }
    const zone = await checkZone(sub);
    if (zone.state !== "active") {
      throw new ConflictError(
        `The recycle needs ${sub}, but its DNS zone is not live in the Cloudflare account saved in Settings (${zone.state}). Fix that first; nothing was deleted.`,
      );
    }
  }

  // 1. Remove the client's users: the ones we created (license, admin role, account),
  //    then any the client created on this domain themselves.
  const activeUsers = od.users.filter((u) => u.status !== "deleted" && !isOperatorEmail(admin, u.email));
  for (const u of activeUsers) {
    await cancelOrderUser(u.id, actor).catch((e) =>
      logger.warn({ err: e, userId: u.id }, "user cancel failed during domain cancel"),
    );
  }
  const purge = await purgeDomainUsers(admin, od.domain);

  // 2. Primary domain: hand the swap + removal to the migration runner.
  if (isPrimary) {
    const runId =
      opts.migrationRunId ??
      (await createMigrationRun({
        label: `Recycle ${od.domain}`,
        projectName: admin.projectName,
        actorId: actor.actorId,
        actorEmail: actor.actorEmail,
      })).id;
    const task = await enqueueMigrationTask({
      migrationRunId: runId,
      adminAccountId: od.adminAccountId!,
      orderDomainId: od.id,
      clientDomain: od.domain,
    });
    await prisma.orderDomain.update({
      where: { id: od.id },
      data: { status: "cancelling", verifyLastError: null },
    });
    await recordPoolEvent({
      adminAccountId: od.adminAccountId!,
      eventType: "migration_enqueued",
      clientLabel: od.domain,
      detail: `Primary-domain recycle queued (migration task ${task.id.slice(0, 8)}).`,
    });
    await refreshOrderStatus(od.orderId);
    logger.info({ domain: od.domain, taskId: task.id }, "primary domain cancel → migration enqueued");
    return {
      ok: true,
      deferred: true,
      migrationTaskId: task.id,
      usersCancelled: activeUsers.length,
      otherUsersDeleted: purge.deleted.length,
      errors: purge.errors,
    };
  }

  // 3. Secondary domain: remove it now.
  const removal = await finalizeClientDomainRemoval(od.id);
  if (!removal.removed) {
    throw new ConflictError(
      `The users on ${od.domain} were removed, but Google did not remove the domain: ${removal.error}. Fix that in the Google Admin console, then cancel the domain again.`,
    );
  }
  return { ok: true, usersCancelled: activeUsers.length, otherUsersDeleted: purge.deleted.length };
}

/**
 * Delete the (now secondary, user-less) client domain from the workspace and finalize
 * the cancellation: mark cancelled, audit, drop the Cloudflare TXT, and return the pool
 * to the available pool if it emptied out. Called directly for secondary domains, and
 * by the migration runner after a successful primary swap.
 *
 * Returns removed=false (and leaves the domain in `cancelling`) when Google refuses the
 * removal, so the pool is never reported free while the domain is still in it.
 */
export async function finalizeClientDomainRemoval(
  orderDomainId: string,
): Promise<{ removed: boolean; error?: string }> {
  const od = await prisma.orderDomain.findUnique({
    where: { id: orderDomainId },
    include: { adminAccount: true },
  });
  if (!od || !od.adminAccount) return { removed: false, error: "order domain or its pool not found" };
  // Idempotent on the actual removal, not on the status.
  if (od.removedAt) return { removed: true };
  const admin = od.adminAccount;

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
      return { removed: false, error };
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

  await removeGoogleVerificationTxt(od.domain).catch(() => {});

  await recordPoolEvent({
    adminAccountId: od.adminAccountId!,
    eventType: "domain_cancelled",
    clientLabel: od.domain,
    detail: "Domain removed from the pool.",
  });

  // When the pool is empty, the permanent sub-domain must hold nothing but our operator,
  // so no user a previous client created there is handed to the next client.
  if (admin.placeholderDomain && operatorOnSubdomain(admin) && (await isPoolEmpty(od.adminAccountId!))) {
    const sub = await purgeDomainUsers(admin, admin.placeholderDomain);
    if (sub.errors.length > 0) {
      logger.warn({ errors: sub.errors, adminAccountId: admin.id }, "sub-domain cleanup incomplete");
    }
  }

  await markPoolIdleIfEmpty(od.adminAccountId!);
  await refreshOrderStatus(od.orderId);
  return { removed: true };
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

/**
 * Cancel a whole project — every active order domain across every admin pool in
 * the project. Each domain runs through cancelOrderDomain (super-admin demoted,
 * users + domain deleted, pool idle-marked). Used when a client cancels their
 * entire project.
 */
export async function cancelProjectByName(projectName: string, actor: ActorInfo = {}) {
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
    where: { adminAccountId: { in: poolIds }, status: { not: "cancelled" }, removedAt: null },
    select: { order: { select: { clientId: true, client: { select: { fullName: true, email: true } } } } },
  });
  const clients = new Map(live.map((d) => [d.order.clientId, d.order.client]));
  if (clients.size > 1) {
    const names = [...clients.values()].map((c) => `${c.fullName} (${c.email})`).join(", ");
    throw new ConflictError(
      `The pools of project "${projectName}" hold orders of ${clients.size} different clients: ${names}. Cancel those orders one by one instead.`,
    );
  }

  const domains = await prisma.orderDomain.findMany({
    where: { adminAccountId: { in: poolIds }, status: { notIn: ["cancelled", "failed"] } },
    select: { id: true },
  });

  // One migration run groups every primary-domain swap in this project, so the
  // operator can watch the whole batch (per-pool step status) in one place.
  const run = await createMigrationRun({
    label: `Cancel project: ${projectName}`,
    projectName,
    actorId: actor.actorId,
    actorEmail: actor.actorEmail,
  });

  let cancelled = 0;
  let queued = 0;
  for (const d of domains) {
    try {
      const r = (await cancelOrderDomain(d.id, actor, { migrationRunId: run.id })) as {
        deferred?: boolean;
      };
      if (r.deferred) queued++;
      else cancelled++;
    } catch (e) {
      logger.warn({ err: e, domainId: d.id }, "domain cancel failed during project cancel");
    }
  }

  // If nothing needed a primary swap, drop the empty run so it doesn't linger.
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
    payload: { poolsInProject: poolIds.length, domainsCancelled: cancelled, migrationsQueued: queued },
  });

  return {
    ok: true,
    poolsInProject: poolIds.length,
    domainsCancelled: cancelled,
    migrationsQueued: queued,
    migrationRunId: queued > 0 ? run.id : null,
  };
}
