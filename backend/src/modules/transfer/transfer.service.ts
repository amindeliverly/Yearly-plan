import { prisma } from "../../lib/database.js";
import { callGoogleApi, googleSku } from "../../lib/googleApiClient.js";
import { NotFoundError, ConflictError } from "../../lib/errors.js";
import { writeAudit } from "../audit/audit.service.js";
import { transferQueue } from "../../lib/queues.js";
import { logger } from "../../lib/logger.js";

export interface TransferRequest {
  clientId: string;
  targetAdminId: string;
  initiatedBy?: string;
  initiatedByEmail?: string;
}

/**
 * Enqueue a transfer job. Validates inputs but actual Google API
 * work runs in the worker.
 *
 * NOTE: This implementation predates the orders model and assumes a single
 * primaryDomain per client. With the new orders system, transfer needs a
 * rewrite to handle multi-domain clients. For now, only single-domain
 * legacy clients are supported.
 */
export async function enqueueTransfer(req: TransferRequest) {
  const client = await prisma.client.findUnique({
    where: { id: req.clientId },
    include: { domains: { where: { removedAt: null } } },
  });
  if (!client) throw new NotFoundError("Client");
  if (!client.primaryDomain) {
    throw new ConflictError("Transfer requires a primary domain on the client (legacy only)");
  }
  if (client.status !== "active") {
    throw new ConflictError(`Client status is '${client.status}' — must be 'active' to transfer`);
  }
  if (!client.assignedAdminId) {
    throw new ConflictError("Client has no source admin");
  }
  if (client.assignedAdminId === req.targetAdminId) {
    throw new ConflictError("Source and target admin are the same");
  }

  const target = await prisma.adminAccount.findUnique({
    where: { id: req.targetAdminId },
  });
  if (!target) throw new NotFoundError("Target admin");
  if (target.status !== "active") {
    throw new ConflictError("Target admin is not active");
  }

  const job = await prisma.provisioningJob.create({
    data: {
      jobType: "transfer",
      status: "pending",
      clientId: client.id,
      sourceAdminId: client.assignedAdminId,
      targetAdminId: target.id,
      initiatedBy: req.initiatedBy ?? null,
      payload: {
        clientId: client.id,
        sourceAdminId: client.assignedAdminId,
        targetAdminId: target.id,
        primaryDomain: client.primaryDomain,
      } satisfies Record<string, unknown>,
    },
  });

  await transferQueue.add(
    "transfer",
    { jobId: job.id },
    { attempts: 1, removeOnComplete: 1000, removeOnFail: 5000 },
  );

  await writeAudit({
    eventType: "client.transfer.queued",
    actorType: "staff",
    actorId: req.initiatedBy,
    actorEmail: req.initiatedByEmail,
    targetType: "client",
    targetId: client.id,
    targetLabel: client.primaryDomain,
    payload: { jobId: job.id, sourceAdminId: client.assignedAdminId, targetAdminId: target.id },
  });

  return { jobId: job.id };
}

export async function executeTransferJob(jobId: string): Promise<void> {
  const job = await prisma.provisioningJob.findUnique({ where: { id: jobId } });
  if (!job) throw new NotFoundError("Job");
  if (!job.sourceAdminId || !job.targetAdminId || !job.clientId) {
    throw new Error("Transfer job missing required fields");
  }

  await prisma.provisioningJob.update({
    where: { id: jobId },
    data: { status: "running", startedAt: new Date() },
  });

  const [source, target, client] = await Promise.all([
    prisma.adminAccount.findUniqueOrThrow({ where: { id: job.sourceAdminId } }),
    prisma.adminAccount.findUniqueOrThrow({ where: { id: job.targetAdminId } }),
    prisma.client.findUniqueOrThrow({ where: { id: job.clientId } }),
  ]);

  if (!client.primaryDomain) {
    throw new Error("Client has no primaryDomain — transfer not supported");
  }
  const primaryDomain = client.primaryDomain;
  const userEmail = `${client.email.split("@")[0]}@${primaryDomain}`;
  const partialState: Record<string, unknown> = { phase: "phase1_starting" };

  try {
    // PHASE 1: build on target
    await callGoogleApi(target.impersonationEmail, async ({ directory }) => {
      await directory.domains.insert({
        customer: target.customerId ?? "my_customer",
        requestBody: { domainName: primaryDomain },
      });
    });
    partialState.targetDomainAdded = true;

    const userRes = await callGoogleApi(target.impersonationEmail, async ({ directory }) => {
      return directory.users.insert({
        requestBody: {
          primaryEmail: userEmail,
          name: {
            givenName: client.fullName.split(" ")[0]!,
            familyName: client.fullName.split(" ").slice(1).join(" ") || "User",
          },
          password: cryptoRandomPassword(),
          changePasswordAtNextLogin: true,
        },
      });
    });
    const newGoogleUserId = userRes.data.id ?? null;
    partialState.targetUserCreated = true;

    await callGoogleApi(target.impersonationEmail, async ({ licensing }) => {
      await licensing.licenseAssignments.insert({
        productId: googleSku.productId,
        skuId: googleSku.skuId,
        requestBody: { userId: userEmail },
      });
    });
    partialState.targetLicenseAssigned = true;

    await callGoogleApi(target.impersonationEmail, async ({ directory }) => {
      await directory.users.makeAdmin({
        userKey: userEmail,
        requestBody: { status: true },
      });
    });
    partialState.superAdminGranted = true;

    // PHASE 2: tear down on source
    partialState.phase = "phase2_starting";

    await callGoogleApi(source.impersonationEmail, async ({ licensing }) => {
      await licensing.licenseAssignments.delete({
        productId: googleSku.productId,
        skuId: googleSku.skuId,
        userId: userEmail,
      });
    }).catch((e) => logger.warn({ err: e }, "source license revoke skipped"));
    partialState.sourceLicenseRevoked = true;

    await callGoogleApi(source.impersonationEmail, async ({ directory }) => {
      await directory.users.delete({ userKey: userEmail });
    }).catch((e) => logger.warn({ err: e }, "source user delete skipped"));
    partialState.sourceUserDeleted = true;

    await callGoogleApi(source.impersonationEmail, async ({ directory }) => {
      await directory.domains.delete({
        customer: source.customerId ?? "my_customer",
        domainName: primaryDomain,
      });
    }).catch((e) => logger.warn({ err: e }, "source domain remove skipped"));
    partialState.sourceDomainRemoved = true;

    await prisma.$transaction(async (tx) => {
      await tx.client.update({
        where: { id: client.id },
        data: {
          assignedAdminId: target.id,
          status: "transferred",
          googleUserId: newGoogleUserId,
        },
      });
      await tx.clientDomain.updateMany({
        where: { clientId: client.id, removedAt: null },
        data: { adminAccountId: target.id },
      });
      await tx.provisioningJob.update({
        where: { id: jobId },
        data: {
          status: "completed",
          completedAt: new Date(),
          result: { ...partialState, newGoogleUserId } as object,
        },
      });
    });

    await writeAudit({
      eventType: "client.transferred",
      actorType: "system",
      targetType: "client",
      targetId: client.id,
      targetLabel: primaryDomain,
      adminAccountId: target.id,
      payload: { jobId, sourceAdminId: source.id, targetAdminId: target.id },
    });
  } catch (err: unknown) {
    const message = (err as Error)?.message ?? "unknown error";
    await prisma.provisioningJob.update({
      where: { id: jobId },
      data: {
        status: "failed",
        completedAt: new Date(),
        errorMessage: message,
        result: partialState as object,
      },
    });
    await writeAudit({
      eventType: "client.transfer.failed",
      severity: "critical",
      actorType: "system",
      targetType: "client",
      targetId: client.id,
      targetLabel: primaryDomain,
      payload: { jobId, error: message, partialState },
    });
    throw err;
  }
}

function cryptoRandomPassword(): string {
  const buf = new Uint8Array(16);
  for (let i = 0; i < buf.length; i++) buf[i] = Math.floor(Math.random() * 256);
  return Buffer.from(buf).toString("base64url") + "Aa1!";
}
