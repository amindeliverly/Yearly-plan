import { prisma, refreshLicenseStatusView } from "../../lib/database.js";
import { callGoogleApi } from "../../lib/googleApiClient.js";
import { logger } from "../../lib/logger.js";
import { config } from "../../lib/config.js";
import { NotFoundError, PoolAccessError } from "../../lib/errors.js";
import { notificationQueue } from "../../lib/queues.js";
import { classifyAccessError, isOurAccount, operatorOnSubdomain } from "../admins/poolOperator.js";

/**
 * Counts the users in a pool's workspace (Google Directory users.list), including
 * users created outside our system. `otherUsers` leaves out our operator admin.
 *
 * Failures are not hidden. A pool whose admin no longer works used to fall back to
 * our own order_users count (often 0), which saved it as "synced, every seat free"
 * and made order auto-pick choose it first.
 */
export async function fetchUsedLicenseCount(operator: {
  impersonationEmail: string;
  consoleEmail?: string | null;
  isPlaceholder?: boolean | null;
  placeholderEmail?: string | null;
}): Promise<{ used: number; otherUsers: number; source: "google_directory" }> {
  let used = 0;
  let otherUsers = 0;
  let pageToken: string | undefined;
  do {
    const res = await callGoogleApi(operator.impersonationEmail, async ({ directory }) =>
      directory.users.list({
        customer: "my_customer",
        maxResults: 500,
        pageToken,
        fields: "users(primaryEmail),nextPageToken",
      }),
    );
    for (const u of res.data.users ?? []) {
      used += 1;
      if (!isOurAccount(operator, u.primaryEmail)) otherUsers += 1;
    }
    pageToken = res.data.nextPageToken ?? undefined;
  } while (pageToken);
  return { used, otherUsers, source: "google_directory" };
}

export async function syncAdminLicense(adminId: string): Promise<{
  used: number;
  free: number;
  total: number;
  source: "google_directory" | "local_db";
}> {
  const admin = await prisma.adminAccount.findUnique({ where: { id: adminId } });
  if (!admin) throw new NotFoundError("Admin account");

  let counted: Awaited<ReturnType<typeof fetchUsedLicenseCount>>;
  try {
    counted = await fetchUsedLicenseCount(admin);
  } catch (e) {
    // Record why the pool can't be reached; a pool we can't reach is never "synced".
    const { status, message } = classifyAccessError(e);
    await prisma.adminAccount.update({
      where: { id: adminId },
      data: { accessStatus: status, accessCheckedAt: new Date(), accessError: message },
    });
    if (status !== "error") throw new PoolAccessError(status, message);
    throw e;
  }
  const source = counted.source;
  let used = counted.used;
  // Seats our own admin never sells are not "used": a legacy placeholder super-admin
  // on an idle pool, and, once a pool has been recycled, the operator admin itself (it
  // lives on the pool's sub-domain and its license is released for every client).
  // Google's users.list counts these accounts; the local-DB fallback (order_users)
  // never does, so only adjust the Google count.
  if (source === "google_directory" && used > 0 && (admin.isPlaceholder || operatorOnSubdomain(admin))) {
    used -= 1;
  }
  const free = Math.max(0, admin.totalLicenses - used);

  await prisma.licenseSnapshot.create({
    data: {
      adminAccountId: adminId,
      totalLicenses: admin.totalLicenses,
      usedLicenses: used,
      freeLicenses: free,
      source: "api_sync",
    },
  });

  // Refresh the materialized view so subsequent dashboard reads see fresh data.
  // We await this so the API response only returns once the dashboard will
  // show updated values. It's fast (<100 ms) even at 1000 admins thanks to
  // CONCURRENT refresh.
  await refreshLicenseStatusView().catch((err) =>
    logger.warn({ err }, "license view refresh failed after single sync"),
  );

  const now = new Date();
  await prisma.adminAccount.update({
    where: { id: adminId },
    data: {
      licenseSyncedAt: now,
      accessStatus: "ok",
      accessCheckedAt: now,
      accessError: null,
      workspaceUserCount: counted.otherUsers,
    },
  });

  if (free <= config.LOW_LICENSE_THRESHOLD) {
    await notificationQueue.add("low-license", {
      adminAccountId: adminId,
      domain: admin.domain,
      free,
      threshold: config.LOW_LICENSE_THRESHOLD,
    });
  }

  return { used, free, total: admin.totalLicenses, source };
}

export async function getCurrentLicenseStatus(adminId: string) {
  const rows = await prisma.$queryRaw<Array<{
    admin_account_id: string;
    total_licenses: number;
    used_licenses: number;
    free_licenses: number;
    snapshot_time: Date;
  }>>`
    SELECT * FROM current_license_status WHERE admin_account_id = ${adminId}
  `;
  return rows[0] ?? null;
}

export async function getLicenseSnapshotHistory(adminId: string, limit = 50) {
  return prisma.licenseSnapshot.findMany({
    where: { adminAccountId: adminId },
    orderBy: { snapshotTime: "desc" },
    take: Math.min(limit, 500),
  });
}

export async function getLicenseSummary() {
  const rows = await prisma.$queryRaw<Array<{
    total_admins: bigint;
    total_capacity: bigint;
    total_used: bigint;
    total_free: bigint;
    critical: bigint;
    low: bigint;
    healthy: bigint;
  }>>`
    SELECT
      COUNT(*)::bigint AS total_admins,
      COALESCE(SUM(s.total_licenses), 0)::bigint AS total_capacity,
      COALESCE(SUM(s.used_licenses), 0)::bigint AS total_used,
      COALESCE(SUM(s.free_licenses), 0)::bigint AS total_free,
      COUNT(*) FILTER (WHERE s.free_licenses <= 2)::bigint AS critical,
      COUNT(*) FILTER (WHERE s.free_licenses BETWEEN 3 AND 5)::bigint AS low,
      COUNT(*) FILTER (WHERE s.free_licenses >= 6)::bigint AS healthy
    FROM admin_accounts a
    LEFT JOIN current_license_status s ON s.admin_account_id = a.id
    WHERE a.status = 'active'
  `;

  const r = rows[0]!;
  return {
    totalAdmins: Number(r.total_admins),
    totalCapacity: Number(r.total_capacity),
    totalUsed: Number(r.total_used),
    totalFree: Number(r.total_free),
    critical: Number(r.critical),
    low: Number(r.low),
    healthy: Number(r.healthy),
  };
}

export async function refreshAllLicenseSnapshots(): Promise<void> {
  await refreshLicenseStatusView();
  logger.info("license_status materialized view refreshed");
}
