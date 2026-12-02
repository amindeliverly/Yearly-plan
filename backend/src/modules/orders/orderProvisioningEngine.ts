import { prisma } from "../../lib/database.js";
import { callGoogleApi, skuFor } from "../../lib/googleApiClient.js";
import { NotFoundError } from "../../lib/errors.js";
import { generateTemporaryPassword } from "../../lib/passwords.js";
import { logger } from "../../lib/logger.js";
import { writeAudit } from "../audit/audit.service.js";
import { recordPoolEvent } from "../admins/poolEvent.service.js";
import { reclaimPoolForOrder } from "../admins/adminRotation.service.js";
import { provisionQueue } from "../../lib/queues.js";
import { generateVerificationToken } from "./domainVerify.service.js";
import { ensureGoogleVerificationTxt } from "../../lib/cloudflare.js";

export async function enqueueOrderProvisioning(orderId: string, initiatedBy?: string, initiatedByEmail?: string) {
  const order = await prisma.order.findUnique({
    where: { id: orderId },
    select: { id: true, orderNumber: true, status: true },
  });
  if (!order) throw new NotFoundError("Order");

  await prisma.order.update({ where: { id: orderId }, data: { status: "provisioning" } });

  const job = await prisma.provisioningJob.create({
    data: {
      jobType: "provision",
      status: "pending",
      initiatedBy: initiatedBy ?? null,
      payload: { orderId, kind: "order" },
    },
  });

  await provisionQueue.add(
    "order-provision",
    { jobId: job.id, orderId },
    { attempts: 1, removeOnComplete: 1000, removeOnFail: 5000 },
  );

  await writeAudit({
    eventType: "order.provision.queued",
    actorType: "staff",
    actorId: initiatedBy,
    actorEmail: initiatedByEmail,
    targetType: "order",
    targetId: orderId,
    targetLabel: order.orderNumber,
    payload: { jobId: job.id },
  });

  return { jobId: job.id };
}

/**
 * Worker entry: provision the entire order — add each domain + generate
 * verification token. User creation is deferred until the domain is
 * verified (Google rejects user creation on unverified domains).
 *
 * If a domain is auto-verified (Google sometimes verifies same-customer
 * domains immediately), we proceed to user creation right away.
 */
export async function executeOrderProvisioning(orderId: string): Promise<void> {
  const order = await prisma.order.findUnique({
    where: { id: orderId },
    include: {
      domains: {
        include: { adminAccount: true, users: { orderBy: { emailPrefix: "asc" } } },
      },
    },
  });
  if (!order) throw new NotFoundError("Order");

  let allDomainsVerifiedAndProvisioned = true;

  for (const od of order.domains) {
    if (!od.adminAccount) {
      allDomainsVerifiedAndProvisioned = false;
      continue;
    }
    const admin = od.adminAccount;
    const impersonationEmail = admin.impersonationEmail;

    await prisma.orderDomain.update({
      where: { id: od.id },
      data: { status: "provisioning" },
    });

    // Step 1: check if domain already exists in this admin pool.
    // If yes, skip the add. Reasons it may exist:
    //   - Previously added via the dashboard
    //   - Added manually by staff via Google Admin Console
    //   - Added by a previous failed/retried order
    let domainAdded = false;
    let alreadyVerified = false;
    try {
      const existing = await callGoogleApi(impersonationEmail, async ({ directory }) => {
        return directory.domains.get({
          customer: admin.customerId ?? "my_customer",
          domainName: od.domain,
        });
      });
      domainAdded = true;
      alreadyVerified = existing.data.verified === true;
    } catch (err) {
      const e = err as { code?: number; status?: number; message?: string };
      const status = e.code ?? e.status;
      // 404 — domain doesn't exist; we'll add it below
      if (status !== 404) {
        logger.warn({ err, domain: od.domain }, "domains.get unexpected error; will try add");
      }
    }

    // Always attempt to generate the Site Verification token first.
    // This works even if the workspace add later fails — staff can give the
    // TXT record to the client immediately so DNS can start propagating.
    let tokenError: string | null = null;
    try {
      const token = await generateVerificationToken(impersonationEmail, od.domain);
      await prisma.orderDomain.update({
        where: { id: od.id },
        data: { verificationToken: token, verificationStatus: "pending_dns" },
      });
      // Auto-add the verification TXT via Cloudflare (kept live). The
      // domain-verify worker then polls Google until the Directory flag flips
      // and provisions users — fully headless.
      await ensureGoogleVerificationTxt(od.domain, token).catch((e) =>
        logger.warn({ err: e, domain: od.domain }, "cloudflare auto-TXT failed"),
      );
    } catch (err) {
      const e = err as { message?: string };
      tokenError = e.message ?? "unknown error";
      logger.warn({ err, domain: od.domain }, "verification token generation failed");
    }

    if (!domainAdded) {
      try {
        await callGoogleApi(impersonationEmail, async ({ directory }) => {
          await directory.domains.insert({
            customer: admin.customerId ?? "my_customer",
            requestBody: { domainName: od.domain },
          });
        });
        domainAdded = true;
        await prisma.orderDomain.update({
          where: { id: od.id },
          data: { addedAt: new Date() },
        });
      } catch (err) {
        const e = err as { code?: number; status?: number; httpStatus?: number; message?: string };
        const status = e.httpStatus ?? e.code ?? e.status;
        if (status === 409 || /already exists/i.test(e.message ?? "")) {
          domainAdded = true;
        } else {
          logger.error({ err, domain: od.domain }, "domain add failed");
          let hint = e.message ?? "unknown error";
          if (status === 403) {
            hint = `Google blocked add (403). Domain may be claimed elsewhere, or this admin lacks domain-management privileges. The verification TXT record has still been generated — share it with the client to start DNS propagation.`;
          }
          await prisma.orderDomain.update({
            where: { id: od.id },
            data: {
              status: "failed",
              verifyLastError: `add domain: ${hint}` + (tokenError ? `; gen token: ${tokenError}` : ""),
            },
          });
          allDomainsVerifiedAndProvisioned = false;
          continue;
        }
      }
    }

    if (alreadyVerified) {
      await prisma.orderDomain.update({
        where: { id: od.id },
        data: {
          verificationStatus: "verified",
          verifiedAt: new Date(),
          verificationToken: null,
        },
      });
      const result = await provisionUsersForDomain(od.id);
      if (!result.allOk) allDomainsVerifiedAndProvisioned = false;
    } else {
      // Domain added but DNS not yet verified.
      await prisma.orderDomain.update({
        where: { id: od.id },
        data: { status: "pending_provision" },
      });
      allDomainsVerifiedAndProvisioned = false;
    }
  }

  await prisma.order.update({
    where: { id: orderId },
    data: { status: allDomainsVerifiedAndProvisioned ? "active" : "pending" },
  });

  await writeAudit({
    eventType: allDomainsVerifiedAndProvisioned
      ? "order.provisioned"
      : "order.awaiting_verification",
    severity: "info",
    actorType: "system",
    targetType: "order",
    targetId: orderId,
    targetLabel: order.orderNumber,
  });
}

/**
 * Create all pending users for a single OrderDomain. Called either inline
 * during initial provisioning (when domain is auto-verified) or after a
 * staff "Verify Now" succeeds.
 */
export async function provisionUsersForDomain(
  orderDomainId: string,
): Promise<{ allOk: boolean; ok: number; failed: number }> {
  const od = await prisma.orderDomain.findUnique({
    where: { id: orderDomainId },
    include: { adminAccount: true, users: true, order: true },
  });
  if (!od) throw new NotFoundError("OrderDomain");
  if (!od.adminAccount) {
    return { allOk: false, ok: 0, failed: 0 };
  }
  const impersonationEmail = od.adminAccount.impersonationEmail;
  const sku = skuFor(od.adminAccount);

  // A client is landing on this pool: clear the idle markers and, on a recycled pool,
  // take the operator admin's license back (the admin itself stays). This runs before
  // any user is created, so the client's last seat isn't still held by the operator.
  await reclaimPoolForOrder(od.adminAccount.id);

  const pendingUsers = od.users.filter((u) => u.status === "pending" || u.status === "failed");

  let ok = 0;
  let failed = 0;
  const activatedIds: string[] = [];
  for (const u of pendingUsers) {
    let googleUserId: string | null = null;
    let tempPassword: string | null = null;

    try {
      // Step 1: create the user (or skip if it already exists from a prior attempt)
      try {
        // If staff supplied a permanent password, use it as-is. Otherwise
        // generate a temporary password and force change on first login.
        const usePermanent = u.passwordIsPermanent && u.tempPassword;
        tempPassword = usePermanent ? u.tempPassword! : generateTemporaryPassword();
        const userRes = await callGoogleApi(impersonationEmail, async ({ directory }) => {
          return directory.users.insert({
            requestBody: {
              primaryEmail: u.email,
              name: { givenName: u.givenName!, familyName: u.familyName! },
              password: tempPassword!,
              changePasswordAtNextLogin: !usePermanent,
            },
          });
        });
        googleUserId = userRes.data.id ?? null;
      } catch (err) {
        const e = err as { code?: number; status?: number; httpStatus?: number; message?: string };
        const status = e.httpStatus ?? e.code ?? e.status;
        const msg = e.message ?? "";
        const alreadyExists =
          status === 409 ||
          /entity already exists/i.test(msg) ||
          /already exists/i.test(msg) ||
          /duplicate/i.test(msg);
        if (alreadyExists) {
          // User already exists from a previous attempt — fetch and proceed with license assignment.
          const existing = await callGoogleApi(impersonationEmail, async ({ directory }) => {
            return directory.users.get({ userKey: u.email });
          });
          googleUserId = existing.data.id ?? null;
          tempPassword = null; // original temp password is no longer known
          logger.info({ email: u.email }, "user already exists — re-using existing Google account");
        } else {
          throw err;
        }
      }

      // Step 2: assign license (skip if already assigned)
      try {
        await callGoogleApi(impersonationEmail, async ({ licensing }) => {
          await licensing.licenseAssignments.insert({
            productId: sku.productId,
            skuId: sku.skuId,
            requestBody: { userId: u.email },
          });
        });
      } catch (err) {
        const e = err as { code?: number; status?: number; httpStatus?: number; message?: string };
        const status = e.httpStatus ?? e.code ?? e.status;
        const msg = e.message ?? "";
        // Treat "already assigned / already has a license" as success.
        const alreadyHasLicense =
          status === 409 ||
          /already (assign|has)/i.test(msg) ||
          /already has a license/i.test(msg) ||
          /duplicate/i.test(msg);
        if (alreadyHasLicense) {
          logger.info(
            { email: u.email },
            "license already assigned to user — treating as success",
          );
        } else {
          throw err;
        }
      }

      await prisma.orderUser.update({
        where: { id: u.id },
        data: {
          status: "active",
          provisionedAt: new Date(),
          googleUserId,
          ...(tempPassword ? { tempPassword } : {}),
          errorMessage: null,
        },
      });
      ok++;
      activatedIds.push(u.id);
    } catch (err) {
      const e = err as { message?: string };
      logger.error({ err, email: u.email }, "user create failed");
      await prisma.orderUser.update({
        where: { id: u.id },
        data: {
          status: "failed",
          errorMessage: e.message ?? "unknown",
          ...(googleUserId ? { googleUserId } : {}),
        },
      });
      failed++;
    }
  }

  // Update order_domain status
  const allUsers = await prisma.orderUser.findMany({
    where: { orderDomainId: od.id },
    select: { status: true },
  });
  const anyFailed = allUsers.some((u) => u.status === "failed");
  const anyPending = allUsers.some((u) => u.status === "pending");
  await prisma.orderDomain.update({
    where: { id: od.id },
    data: {
      status: anyFailed ? (anyPending ? "provisioning" : "failed") : "active",
    },
  });

  // If the domain's designated admin (first user) was provisioned in THIS
  // pass, grant it Google super-admin so the client can self-manage their
  // domain at admin.google.com. One pool = one client, so full super-admin is
  // safe — there is no cross-client isolation to protect.
  const designatedAdmin = od.users.find((u) => u.isWorkspaceAdmin);
  if (designatedAdmin && activatedIds.includes(designatedAdmin.id)) {
    await grantWorkspaceSuperAdmin(impersonationEmail, designatedAdmin);
  }

  if (ok > 0) {
    await recordPoolEvent({
      adminAccountId: od.adminAccount.id,
      eventType: "domain_provisioned",
      clientLabel: od.domain,
      detail: `${ok} user(s) provisioned.`,
    });
  }

  // Bubble up to order status
  await refreshOrderStatus(od.orderId);

  return { allOk: failed === 0, ok, failed };
}

/**
 * Grant Google super-admin to a designated order user (the first user of its
 * domain). makeAdmin is idempotent; non-fatal on failure (logged). Called once,
 * right after the designated user is provisioned.
 */
async function grantWorkspaceSuperAdmin(
  impersonationEmail: string,
  user: { id: string; email: string; orderId: string; adminAccountId: string | null },
): Promise<void> {
  try {
    await callGoogleApi(impersonationEmail, async ({ directory }) => {
      await directory.users.makeAdmin({
        userKey: user.email,
        requestBody: { status: true },
      });
    });
    await writeAudit({
      eventType: "order_user.granted_admin",
      actorType: "system",
      targetType: "order_user",
      targetId: user.id,
      targetLabel: user.email,
      adminAccountId: user.adminAccountId ?? undefined,
      payload: { orderId: user.orderId },
    });
    if (user.adminAccountId) {
      await recordPoolEvent({
        adminAccountId: user.adminAccountId,
        eventType: "admin_granted",
        adminEmail: user.email,
        detail: "First user of the domain granted Google super-admin.",
      });
    }
  } catch (err) {
    logger.warn(
      { err, email: user.email },
      "makeAdmin (designated admin) failed — grant manually or re-provision",
    );
  }
}

/**
 * Re-derive the order's overall status from its constituent domains.
 */
export async function refreshOrderStatus(orderId: string): Promise<void> {
  const domains = await prisma.orderDomain.findMany({
    where: { orderId },
    select: { status: true, verificationStatus: true },
  });
  const allActive = domains.every((d) => d.status === "active" && d.verificationStatus === "verified");
  const anyFailed = domains.some((d) => d.status === "failed");
  const anyVerified = domains.some((d) => d.verificationStatus === "verified");

  let next: "pending" | "active" | "partially_active";
  if (allActive) next = "active";
  else if (anyVerified || anyFailed) next = "partially_active";
  else next = "pending";

  await prisma.order.update({
    where: { id: orderId },
    data: { status: next },
  });
}
