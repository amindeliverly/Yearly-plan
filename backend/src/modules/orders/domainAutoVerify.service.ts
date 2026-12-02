import { prisma } from "../../lib/database.js";
import { callGoogleApi } from "../../lib/googleApiClient.js";
import { logger } from "../../lib/logger.js";
import { generateVerificationToken, verifyDomain } from "./domainVerify.service.js";
import {
  ensureGoogleVerificationTxt,
  isCloudflareConfigured,
} from "../../lib/cloudflare.js";
import { provisionUsersForDomain } from "./orderProvisioningEngine.js";

/**
 * The DIRECTORY verified flag = the real truth (what the Admin console shows).
 * siteVerification returning 200 only proves ownership; user creation needs the
 * Directory flag to flip true, which lags (minutes up to ~3h). We poll this.
 */
async function directoryVerified(
  impersonationEmail: string,
  customerId: string | null,
  domain: string,
): Promise<boolean> {
  try {
    const res = await callGoogleApi(impersonationEmail, async ({ directory }) =>
      directory.domains.get({ customer: customerId ?? "my_customer", domainName: domain }),
    );
    return res.data.verified === true;
  } catch {
    return false;
  }
}

type AdvanceResult = "provisioned" | "waiting" | "no_cloudflare" | "error";

/**
 * One attempt to move an OrderDomain toward "verified + provisioned", fully
 * headless:
 *   1. ensure the domain is added to the workspace
 *   2. ensure a token + a LIVE Cloudflare TXT record
 *   3. run siteVerification (idempotent, NO owners — DWD caller is owner)
 *   4. read the Directory verified flag (the real truth)
 *   5. when verified, provision the pending users
 * The worker calls this repeatedly until it returns "provisioned".
 */
export async function advanceDomainVerification(orderDomainId: string): Promise<AdvanceResult> {
  const od = await prisma.orderDomain.findUnique({
    where: { id: orderDomainId },
    include: { adminAccount: true },
  });
  if (!od || !od.adminAccount) return "error";
  const imp = od.adminAccount.impersonationEmail;
  const cust = od.adminAccount.customerId;

  try {
    // 1. ensure the domain is on the workspace (idempotent — 409 = already there)
    await callGoogleApi(imp, async ({ directory }) =>
      directory.domains.insert({
        customer: cust ?? "my_customer",
        requestBody: { domainName: od.domain },
      }),
    ).catch((e: unknown) => {
      const err = e as { code?: number; status?: number; httpStatus?: number; message?: string };
      const s = err.httpStatus ?? err.code ?? err.status;
      if (s !== 409 && !/exists/i.test(err.message ?? "")) throw e;
    });

    // 2. verification token
    let token = od.verificationToken;
    if (!token) {
      token = await generateVerificationToken(imp, od.domain);
      await prisma.orderDomain.update({
        where: { id: od.id },
        data: { verificationToken: token, verificationStatus: "pending_dns" },
      });
    }

    // 3. Cloudflare TXT (must stay live)
    if (!(await isCloudflareConfigured())) return "no_cloudflare";
    await ensureGoogleVerificationTxt(od.domain, token);

    // 4. siteVerification — proves ownership (idempotent, no owners)
    await verifyDomain(imp, od.domain);

    // 5. Directory truth
    const verified = await directoryVerified(imp, cust, od.domain);
    if (!verified) {
      await prisma.orderDomain.update({
        where: { id: od.id },
        data: { verificationStatus: "verifying" },
      });
      return "waiting";
    }

    // 6. verified → provision users
    await prisma.orderDomain.update({
      where: { id: od.id },
      data: { verificationStatus: "verified", verifiedAt: new Date(), verifyLastError: null },
    });
    await provisionUsersForDomain(od.id);
    return "provisioned";
  } catch (e) {
    const msg = (e as Error).message ?? "error";
    logger.warn({ err: e, domain: od.domain }, "advanceDomainVerification error");
    await prisma.orderDomain
      .update({ where: { id: od.id }, data: { verifyLastError: msg.slice(0, 300) } })
      .catch(() => {});
    return "error";
  }
}

/**
 * Worker sweep — advance every OrderDomain still awaiting verification. Bounded
 * to recently-created domains so an old stuck one doesn't get hammered forever.
 */
export async function sweepPendingVerifications(): Promise<{
  checked: number;
  provisioned: number;
  waiting: number;
}> {
  const pending = await prisma.orderDomain.findMany({
    where: {
      adminAccountId: { not: null },
      status: { in: ["pending_provision", "provisioning"] },
      verificationStatus: { in: ["pending_dns", "verifying"] },
      createdAt: { gte: new Date(Date.now() - 3 * 24 * 3600 * 1000) },
    },
    select: { id: true },
    take: 100,
  });

  let provisioned = 0;
  let waiting = 0;
  for (const d of pending) {
    const r = await advanceDomainVerification(d.id);
    if (r === "provisioned") provisioned++;
    else if (r === "waiting") waiting++;
  }
  return { checked: pending.length, provisioned, waiting };
}
