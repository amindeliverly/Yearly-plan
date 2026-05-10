import { prisma } from "../../lib/database.js";
import { callGoogleApi, googleSku } from "../../lib/googleApiClient.js";
import { CapacityError, NotFoundError } from "../../lib/errors.js";
import { generateTemporaryPassword } from "../../lib/passwords.js";
import { logger } from "../../lib/logger.js";
import { writeAudit } from "../audit/audit.service.js";
import { pickBestAdminForProvision } from "../admins/admin.service.js";
import { ensureClientCanBeProvisioned } from "../clients/client.service.js";
import { provisionQueue } from "../../lib/queues.js";

export interface ProvisionRequest {
  fullName: string;
  email: string;
  primaryDomain: string;
  companyName?: string;
  phone?: string;
  subscriptionType: string;
  seatsPurchased?: number;
  costPerSeat?: number;
  billingCycle?: "monthly" | "yearly";
  initiatedBy?: string;
  initiatedByEmail?: string;
}

/**
 * Step 1-4: validate, pick admin, create job, enqueue.
 * Returns the created job — the worker performs the actual Google API calls.
 */
export async function enqueueProvision(req: ProvisionRequest) {
  await ensureClientCanBeProvisioned(req.email, req.primaryDomain);

  const adminId = await pickBestAdminForProvision();
  if (!adminId) {
    throw new CapacityError(
      "All admin accounts are at full license capacity. Provision rejected.",
    );
  }

  const job = await prisma.provisioningJob.create({
    data: {
      jobType: "provision",
      status: "pending",
      targetAdminId: adminId,
      initiatedBy: req.initiatedBy ?? null,
      payload: { ...req, selectedAdminId: adminId },
    },
  });

  await provisionQueue.add(
    "provision",
    { jobId: job.id },
    {
      attempts: 1,
      removeOnComplete: 1000,
      removeOnFail: 5000,
    },
  );

  await writeAudit({
    eventType: "client.provision.queued",
    actorType: "staff",
    actorId: req.initiatedBy,
    actorEmail: req.initiatedByEmail,
    targetType: "client",
    targetLabel: req.primaryDomain,
    adminAccountId: adminId,
    payload: { jobId: job.id, selectedAdminId: adminId },
  });

  return { jobId: job.id, selectedAdminId: adminId };
}

interface ProvisionStep {
  name: string;
  rollback?: () => Promise<void>;
}

/**
 * Step 5-8: actual Google API work. Called by the worker.
 * Performs each step and rolls back already-completed steps on any failure.
 */
export async function executeProvisionJob(jobId: string): Promise<void> {
  const job = await prisma.provisioningJob.findUnique({ where: { id: jobId } });
  if (!job) throw new NotFoundError(`ProvisioningJob ${jobId}`);
  if (!job.targetAdminId) throw new Error("targetAdminId missing on job");
  if (!job.payload) throw new Error("payload missing on job");

  await prisma.provisioningJob.update({
    where: { id: jobId },
    data: { status: "running", startedAt: new Date() },
  });

  const payload = job.payload as unknown as ProvisionRequest & { selectedAdminId: string };
  const admin = await prisma.adminAccount.findUnique({ where: { id: job.targetAdminId } });
  if (!admin) throw new NotFoundError("Admin account");

  const completedSteps: ProvisionStep[] = [];
  const tempPassword = generateTemporaryPassword();
  const [givenName, ...familyParts] = payload.fullName.split(" ");
  const familyName = familyParts.join(" ") || givenName!;
  const userEmail = `${payload.email.split("@")[0]}@${payload.primaryDomain}`;

  let createdGoogleUserId: string | null = null;
  let createdGoogleDomainId: string | null = null;
  let licenseAssigned = false;

  try {
    // Step a: Create user in Google Directory
    const userRes = await callGoogleApi(admin.impersonationEmail, async ({ directory }) => {
      return directory.users.insert({
        requestBody: {
          primaryEmail: userEmail,
          name: { givenName: givenName!, familyName },
          password: tempPassword,
          changePasswordAtNextLogin: true,
        },
      });
    });
    createdGoogleUserId = userRes.data.id ?? null;
    completedSteps.push({
      name: "create_user",
      rollback: async () => {
        await callGoogleApi(admin.impersonationEmail, async ({ directory }) => {
          await directory.users.delete({ userKey: userEmail });
        }).catch((e) => logger.error({ err: e }, "rollback create_user failed"));
      },
    });

    // Step b: Add domain to admin workspace
    const domainRes = await callGoogleApi(admin.impersonationEmail, async ({ directory }) => {
      return directory.domains.insert({
        customer: admin.customerId ?? "my_customer",
        requestBody: { domainName: payload.primaryDomain },
      });
    });
    createdGoogleDomainId = (domainRes.data as { domainName?: string }).domainName ?? null;
    completedSteps.push({
      name: "add_domain",
      rollback: async () => {
        await callGoogleApi(admin.impersonationEmail, async ({ directory }) => {
          await directory.domains.delete({
            customer: admin.customerId ?? "my_customer",
            domainName: payload.primaryDomain,
          });
        }).catch((e) => logger.error({ err: e }, "rollback add_domain failed"));
      },
    });

    // Step c: Assign license to user
    await callGoogleApi(admin.impersonationEmail, async ({ licensing }) => {
      return licensing.licenseAssignments.insert({
        productId: googleSku.productId,
        skuId: googleSku.skuId,
        requestBody: { userId: userEmail },
      });
    });
    licenseAssigned = true;
    completedSteps.push({
      name: "assign_license",
      rollback: async () => {
        await callGoogleApi(admin.impersonationEmail, async ({ licensing }) => {
          await licensing.licenseAssignments.delete({
            productId: googleSku.productId,
            skuId: googleSku.skuId,
            userId: userEmail,
          });
        }).catch((e) => logger.error({ err: e }, "rollback assign_license failed"));
      },
    });

    // Step d: Persist client + domain + subscription in DB (transaction)
    const result = await prisma.$transaction(async (tx) => {
      const client = await tx.client.create({
        data: {
          fullName: payload.fullName,
          email: payload.email.toLowerCase(),
          companyName: payload.companyName,
          phone: payload.phone,
          assignedAdminId: admin.id,
          googleUserId: createdGoogleUserId,
          primaryDomain: payload.primaryDomain.toLowerCase(),
          status: "active",
          provisionedAt: new Date(),
        },
      });
      await tx.clientDomain.create({
        data: {
          clientId: client.id,
          adminAccountId: admin.id,
          domain: payload.primaryDomain.toLowerCase(),
          isPrimary: true,
          googleDomainId: createdGoogleDomainId,
          verified: false,
        },
      });
      await tx.subscription.create({
        data: {
          entityType: "client",
          entityId: client.id,
          subscriptionType: payload.subscriptionType,
          skuId: googleSku.skuId,
          seatsPurchased: payload.seatsPurchased ?? 1,
          billingCycle: payload.billingCycle ?? "yearly",
          startDate: new Date(),
          endDate: addYears(new Date(), 1),
          renewalDate: addYears(new Date(), 1),
          costPerSeat: payload.costPerSeat,
          status: "active",
        },
      });
      return client;
    });

    await prisma.provisioningJob.update({
      where: { id: jobId },
      data: {
        status: "completed",
        completedAt: new Date(),
        clientId: result.id,
        result: {
          clientId: result.id,
          googleUserId: createdGoogleUserId,
          tempPassword,
          assignedAdminId: admin.id,
          userEmail,
        },
      },
    });

    await writeAudit({
      eventType: "client.provisioned",
      actorType: "staff",
      actorId: payload.initiatedBy,
      actorEmail: payload.initiatedByEmail,
      targetType: "client",
      targetId: result.id,
      targetLabel: payload.primaryDomain,
      adminAccountId: admin.id,
      payload: {
        userEmail,
        googleUserId: createdGoogleUserId,
        jobId,
      },
    });
  } catch (err: unknown) {
    logger.error({ err, jobId }, "provision job failed — rolling back");
    for (const step of [...completedSteps].reverse()) {
      if (step.rollback) await step.rollback();
    }
    const message = (err as Error)?.message ?? "unknown error";
    await prisma.provisioningJob.update({
      where: { id: jobId },
      data: {
        status: "rolled_back",
        completedAt: new Date(),
        errorMessage: message,
        result: {
          rolledBackSteps: completedSteps.map((s) => s.name),
          licenseAssigned,
        },
      },
    });
    await writeAudit({
      eventType: "client.provision.failed",
      severity: "error",
      actorType: "system",
      targetType: "client",
      targetLabel: payload.primaryDomain,
      adminAccountId: admin.id,
      payload: { jobId, error: message, rolledBackSteps: completedSteps.map((s) => s.name) },
    });
    throw err;
  }
}

function addYears(d: Date, n: number): Date {
  const out = new Date(d);
  out.setFullYear(out.getFullYear() + n);
  return out;
}
