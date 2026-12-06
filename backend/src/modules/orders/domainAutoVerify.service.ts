import type { Prisma } from "@prisma/client";
import { prisma } from "../../lib/database.js";
import { callGoogleApi } from "../../lib/googleApiClient.js";
import { logger } from "../../lib/logger.js";
import { generateVerificationToken, publishVerificationTxt, verifyDomain } from "./domainVerify.service.js";
import { isDnsConfigured } from "../../lib/dns/index.js";
import {
  BILLING_HOLD_STATUSES,
  CLOSED_ORDER_STATUSES,
  insertOpenOrderDomain,
  provisionUsersForDomain,
  sweepRecycledPools,
} from "./orderProvisioningEngine.js";
import { isRecycledPool } from "../admins/poolOperator.js";
import { finishUnfinishedCancels } from "./orderCancellation.service.js";
import { sweepDomainRecords } from "./domainRecords.service.js";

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

type AdvanceResult = "provisioned" | "waiting" | "no_dns" | "error" | "closed";

/** Write to an order domain only while no cancel has taken it (false: nothing written). */
async function setOpen(orderDomainId: string, data: Prisma.OrderDomainUpdateManyMutationInput): Promise<boolean> {
  const r = await prisma.orderDomain.updateMany({
    where: { id: orderDomainId, status: { notIn: ["cancelling", "cancelled"] }, removedAt: null },
    data,
  });
  return r.count > 0;
}

/**
 * One attempt to move an OrderDomain toward "verified + provisioned", fully
 * headless:
 *   1. ensure the domain is added to the workspace (insertOpenOrderDomain: never a
 *      domain a cancel took meanwhile; on a recycled pool under the pool's lock)
 *   2. ensure a token + a LIVE TXT record, published through a DNS account (the one
 *      chosen for the domain, else the one that holds its zone)
 *   3. run siteVerification (idempotent, NO owners — DWD caller is owner)
 *   4. read the Directory verified flag (the real truth)
 *   5. when verified, provision the pending users
 * The worker calls this repeatedly until it returns "provisioned". "closed": the domain
 * is being or has been cancelled (read again here: the sweep listed it earlier), so
 * nothing was done.
 */
export async function advanceDomainVerification(orderDomainId: string): Promise<AdvanceResult> {
  const od = await prisma.orderDomain.findUnique({
    where: { id: orderDomainId },
    include: { adminAccount: true, order: { select: { status: true } } },
  });
  if (!od || !od.adminAccount) return "error";
  if (od.status === "cancelling" || od.status === "cancelled" || od.removedAt || CLOSED_ORDER_STATUSES.includes(od.order.status)) {
    return "closed";
  }
  const imp = od.adminAccount.impersonationEmail;
  const cust = od.adminAccount.customerId;

  try {
    // 1. ensure the domain is on the workspace (idempotent — already there is fine)
    const added = await insertOpenOrderDomain(od.id);
    if (added === "closed") return "closed";
    if (added === "busy") return "waiting";

    // 2. verification token
    let token = od.verificationToken;
    if (!token) {
      token = await generateVerificationToken(imp, od.domain);
      if (!(await setOpen(od.id, { verificationToken: token, verificationStatus: "pending_dns" }))) return "closed";
    }

    // 3. the TXT record (must stay live; the outcome is journaled for the order's progress).
    //    Without any DNS account the record is added by hand and staff press Verify now.
    //    A DNS failure (a provider refusing, an unrelated account that could not be asked,
    //    the domain's account turned off) does not stop the check below: the record may
    //    be live already or added by hand, and Google is the judge.
    if (!od.dnsAccountId && !(await isDnsConfigured())) return "no_dns";
    const txt = await publishVerificationTxt(od, token, od.adminAccountId);
    if (txt.outcome === "error") {
      logger.warn({ err: (txt.error as Error)?.message ?? String(txt.error), domain: od.domain }, "verification TXT not published; asking Google anyway");
    }

    // 4. siteVerification — proves ownership (idempotent, no owners)
    await verifyDomain(imp, od.domain);

    // 5. Directory truth
    const verified = await directoryVerified(imp, cust, od.domain);
    if (!verified) {
      if (!(await setOpen(od.id, { verificationStatus: "verifying" }))) return "closed";
      return "waiting";
    }

    // 6. verified → provision users
    if (!(await setOpen(od.id, { verificationStatus: "verified", verifiedAt: new Date(), verifyLastError: null }))) {
      return "closed";
    }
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

/** How far back the sweep looks: an old stuck domain is left to staff instead of retried forever. */
export const SWEEP_WINDOW_MS = 3 * 24 * 3600 * 1000;

/**
 * Worker sweep, every few minutes:
 *   1. advance every OrderDomain still awaiting verification
 *   2. recycled pools (sweepRecycledPools): delete our operator a hand-over left
 *      behind, place the users still pending on them (however old), and finish a
 *      hand-over that waits for the client's admin
 *   3. resume the other verified domains of recycled pools whose users still wait (a
 *      placement stopped before the pool was reclaimed, which step 2 does not see)
 *   4. finish the cancels that emptied a recycled pool but did not secure our admin and
 *      mark the pool available (finishUnfinishedCancels: a cancel that stopped, or whose
 *      securing failed); until then the pool is not offered to new clients
 *   5. the mail records (MX, SPF, DMARC) of new order domains: one pass per domain whose
 *      records are not done yet (sweepDomainRecords; last, so slow DNS can't hold up the
 *      steps above)
 * Steps 1, 3 and 5 look only at recently created domains, so an old stuck one doesn't get
 * hammered forever. Domains of a cancelled order are never touched.
 *
 * Step 3 never touches a legacy pool: its placement holds nobody back, so a verified
 * domain there with users still pending or failed waits for staff (Retry or Verify Now),
 * as it always has. Nor does it place users of a suspended (unpaid) order.
 */
export async function sweepPendingVerifications(): Promise<{
  checked: number;
  provisioned: number;
  waiting: number;
  resumed: number;
  handedOver: number;
  operatorsRemoved: number;
  cancelsFinished: number;
  recordPasses: number;
}> {
  const since = new Date(Date.now() - SWEEP_WINDOW_MS);
  const openOrder = { status: { notIn: CLOSED_ORDER_STATUSES } };
  const pending = await prisma.orderDomain.findMany({
    where: {
      adminAccountId: { not: null },
      status: { in: ["pending_provision", "provisioning"] },
      verificationStatus: { in: ["pending_dns", "verifying"] },
      createdAt: { gte: since },
      order: openOrder,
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

  let pools = { handedOver: 0, operatorsRemoved: 0, resumed: [] as string[] };
  try {
    // the domains step 1 just worked on (placed, when verified) are not placed again in
    // this sweep: Google's list of accounts can lag the accounts step 1 created
    pools = await sweepRecycledPools({ skipDomainIds: pending.map((d) => d.id) });
  } catch (e) {
    logger.warn({ err: e }, "recycled pool sweep failed");
  }

  const held = await prisma.orderDomain.findMany({
    where: {
      adminAccountId: { not: null },
      // recycled pools only (a legacy "Reset to available" pool stores one too: checked below)
      adminAccount: { placeholderDomain: { not: null } },
      status: { in: ["pending_provision", "provisioning"] },
      verificationStatus: "verified",
      users: { some: { status: "pending" } },
      createdAt: { gte: since },
      order: { status: { notIn: [...CLOSED_ORDER_STATUSES, ...BILLING_HOLD_STATUSES] } },
      // placed a moment ago in this sweep
      id: { notIn: [...pending.map((d) => d.id), ...pools.resumed] },
    },
    select: {
      id: true,
      adminAccount: {
        select: {
          impersonationEmail: true,
          consoleEmail: true,
          isPlaceholder: true,
          placeholderEmail: true,
          placeholderDomain: true,
        },
      },
    },
    orderBy: { createdAt: "asc" },
    take: 100,
  });
  let resumed = pools.resumed.length;
  for (const d of held) {
    if (!d.adminAccount || !isRecycledPool(d.adminAccount)) continue;
    try {
      await provisionUsersForDomain(d.id);
      resumed++;
    } catch (e) {
      logger.warn({ err: e, orderDomainId: d.id }, "resuming pending users failed");
    }
  }

  let cancelsFinished = 0;
  try {
    cancelsFinished = await finishUnfinishedCancels();
  } catch (e) {
    logger.warn({ err: e }, "finishing unfinished cancels failed");
  }

  let recordPasses = 0;
  try {
    recordPasses = await sweepDomainRecords({ since });
  } catch (e) {
    logger.warn({ err: e }, "DNS records sweep failed");
  }

  return {
    checked: pending.length,
    provisioned,
    waiting,
    resumed,
    handedOver: pools.handedOver,
    operatorsRemoved: pools.operatorsRemoved,
    cancelsFinished,
    recordPasses,
  };
}
