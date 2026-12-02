import { prisma } from "../../lib/database.js";
import { callGoogleApi, googleSku } from "../../lib/googleApiClient.js";
import { NotFoundError } from "../../lib/errors.js";
import { logger } from "../../lib/logger.js";
import { config } from "../../lib/config.js";
import { writeAudit } from "../audit/audit.service.js";
import { deprovisionQueue } from "../../lib/queues.js";
import { googleStatus } from "../admins/poolOperator.js";

export interface DeprovisionRequest {
  domain: string;
  reason?: string;
  initiatedBy?: string;
  initiatedByEmail?: string;
}

/**
 * Step 1-4: domain lookup, soft-cancel, schedule worker after undo window.
 */
export async function enqueueDeprovision(req: DeprovisionRequest) {
  const lower = req.domain.toLowerCase();
  const clientDomain = await prisma.clientDomain.findFirst({
    where: { domain: lower, removedAt: null },
    include: { client: true, adminAccount: true },
  });
  if (!clientDomain) {
    throw new NotFoundError(`Domain ${req.domain}`);
  }

  const scheduledFor = new Date(Date.now() + config.CANCEL_UNDO_WINDOW_SECONDS * 1000);

  const job = await prisma.provisioningJob.create({
    data: {
      jobType: "deprovision",
      status: "scheduled",
      clientId: clientDomain.clientId,
      sourceAdminId: clientDomain.adminAccountId,
      initiatedBy: req.initiatedBy ?? null,
      scheduledFor,
      payload: {
        domain: lower,
        reason: req.reason,
        clientId: clientDomain.clientId,
        adminAccountId: clientDomain.adminAccountId,
        clientEmail: clientDomain.client.email,
        googleUserId: clientDomain.client.googleUserId,
        impersonationEmail: clientDomain.adminAccount.impersonationEmail,
        customerId: clientDomain.adminAccount.customerId,
      },
    },
  });

  await prisma.client.update({
    where: { id: clientDomain.clientId },
    data: { status: "pending_cancel" },
  });

  await deprovisionQueue.add(
    "deprovision",
    { jobId: job.id },
    {
      delay: config.CANCEL_UNDO_WINDOW_SECONDS * 1000,
      attempts: 1,
      removeOnComplete: 1000,
      removeOnFail: 5000,
    },
  );

  await writeAudit({
    eventType: "client.deprovision.scheduled",
    actorType: "staff",
    actorId: req.initiatedBy,
    actorEmail: req.initiatedByEmail,
    targetType: "client",
    targetId: clientDomain.clientId,
    targetLabel: lower,
    adminAccountId: clientDomain.adminAccountId,
    payload: { jobId: job.id, scheduledFor, reason: req.reason },
  });

  return {
    jobId: job.id,
    scheduledFor,
    client: {
      id: clientDomain.client.id,
      email: clientDomain.client.email,
      fullName: clientDomain.client.fullName,
      domain: lower,
    },
  };
}

export async function cancelDeprovision(jobId: string, actorId?: string, actorEmail?: string): Promise<void> {
  const job = await prisma.provisioningJob.findUnique({ where: { id: jobId } });
  if (!job) throw new NotFoundError("Job");
  if (job.status !== "scheduled") {
    throw new Error(`Cannot cancel a job with status '${job.status}'`);
  }

  await prisma.$transaction(async (tx) => {
    await tx.provisioningJob.update({
      where: { id: jobId },
      data: { status: "cancelled", completedAt: new Date() },
    });
    if (job.clientId) {
      await tx.client.update({
        where: { id: job.clientId },
        data: { status: "active" },
      });
    }
  });

  // Remove job from BullMQ if still queued
  const queueJobs = await deprovisionQueue.getJobs(["delayed", "waiting"]);
  for (const j of queueJobs) {
    if ((j.data as { jobId?: string }).jobId === jobId) {
      await j.remove();
    }
  }

  await writeAudit({
    eventType: "client.deprovision.cancelled",
    actorType: "staff",
    actorId,
    actorEmail,
    targetType: "client",
    targetId: job.clientId,
    payload: { jobId },
  });
}

/**
 * Step 5-7: actual Google API deletions. Called by worker after undo window.
 */
export async function executeDeprovisionJob(jobId: string): Promise<void> {
  const job = await prisma.provisioningJob.findUnique({ where: { id: jobId } });
  if (!job) throw new NotFoundError("Job");
  if (job.status === "cancelled") {
    logger.info({ jobId }, "skipping cancelled deprovision job");
    return;
  }

  await prisma.provisioningJob.update({
    where: { id: jobId },
    data: { status: "running", startedAt: new Date() },
  });

  const payload = job.payload as unknown as {
    domain: string;
    clientId: string;
    adminAccountId: string;
    clientEmail: string;
    googleUserId: string | null;
    impersonationEmail: string;
    customerId: string | null;
  };

  const errors: string[] = [];

  try {
    // Determine the workspace user email to delete (it lives at @<client domain>)
    const userEmail = `${payload.clientEmail.split("@")[0]}@${payload.domain}`;

    // Step a: revoke license
    try {
      await callGoogleApi(payload.impersonationEmail, async ({ licensing }) => {
        await licensing.licenseAssignments.delete({
          productId: googleSku.productId,
          skuId: googleSku.skuId,
          userId: userEmail,
        });
      });
    } catch (e: unknown) {
      // callGoogleApi keeps Google's HTTP status in httpStatus; its `code` is a string.
      const code = googleStatus(e);
      if (code !== 404) {
        errors.push(`license revoke: ${(e as Error).message}`);
      }
    }

    // Step b: delete user
    try {
      await callGoogleApi(payload.impersonationEmail, async ({ directory }) => {
        await directory.users.delete({ userKey: userEmail });
      });
    } catch (e: unknown) {
      // callGoogleApi keeps Google's HTTP status in httpStatus; its `code` is a string.
      const code = googleStatus(e);
      if (code !== 404) {
        errors.push(`user delete: ${(e as Error).message}`);
      }
    }

    // Step c: remove domain
    try {
      await callGoogleApi(payload.impersonationEmail, async ({ directory }) => {
        await directory.domains.delete({
          customer: payload.customerId ?? "my_customer",
          domainName: payload.domain,
        });
      });
    } catch (e: unknown) {
      // callGoogleApi keeps Google's HTTP status in httpStatus; its `code` is a string.
      const code = googleStatus(e);
      if (code !== 404) {
        errors.push(`domain delete: ${(e as Error).message}`);
      }
    }

    if (errors.length > 0) {
      throw new Error(errors.join("; "));
    }

    // Step d: persist DB updates
    await prisma.$transaction(async (tx) => {
      await tx.clientDomain.updateMany({
        where: { clientId: payload.clientId, domain: payload.domain, removedAt: null },
        data: { removedAt: new Date() },
      });
      await tx.client.update({
        where: { id: payload.clientId },
        data: { status: "cancelled", cancelledAt: new Date() },
      });
      await tx.subscription.updateMany({
        where: { entityType: "client", entityId: payload.clientId, status: "active" },
        data: { status: "cancelled" },
      });
      await tx.provisioningJob.update({
        where: { id: jobId },
        data: { status: "completed", completedAt: new Date() },
      });
    });

    await writeAudit({
      eventType: "client.deprovisioned",
      actorType: "system",
      targetType: "client",
      targetId: payload.clientId,
      targetLabel: payload.domain,
      adminAccountId: payload.adminAccountId,
      payload: { jobId },
    });
  } catch (err: unknown) {
    const message = (err as Error)?.message ?? "unknown error";
    await prisma.provisioningJob.update({
      where: { id: jobId },
      data: {
        status: "failed",
        completedAt: new Date(),
        errorMessage: message,
      },
    });
    await writeAudit({
      eventType: "client.deprovision.failed",
      severity: "error",
      actorType: "system",
      targetType: "client",
      targetId: payload.clientId,
      targetLabel: payload.domain,
      adminAccountId: payload.adminAccountId,
      payload: { jobId, error: message },
    });
    throw err;
  }
}
