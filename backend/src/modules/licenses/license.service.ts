import { prisma, refreshLicenseStatusView } from "../../lib/database.js";
import { callGoogleApi, skuFor } from "../../lib/googleApiClient.js";
import { logger } from "../../lib/logger.js";
import { config } from "../../lib/config.js";
import { NotFoundError } from "../../lib/errors.js";
import { notificationQueue } from "../../lib/queues.js";

/**
 * Returns the used-license count for an admin pool.
 *
 * Primary source: Google Directory API users.list. This counts EVERY user
 * in the workspace, including pre-existing users created outside our system.
 *
 * Fallback: if Google denies the list operation (some workspace ACLs return
 * 403 even with valid DWD), we fall back to counting our own DB's
 * order_users that are pointed at this admin pool and not yet deleted.
 * This will under-count pre-existing users but never blocks the sync.
 */
export async function fetchUsedLicenseCount(
  impersonationEmail: string,
  _sku: { productId: string; skuId: string },
  adminAccountId?: string,
): Promise<{ used: number; source: "google_directory" | "local_db" }> {
  try {
    let total = 0;
    let pageToken: string | undefined;
    do {
      const res = await callGoogleApi(impersonationEmail, async ({ directory }) => {
        return directory.users.list({
          customer: "my_customer",
          maxResults: 500,
          pageToken,
        });
      });
      total += res.data.users?.length ?? 0;
      pageToken = res.data.nextPageToken ?? undefined;
    } while (pageToken);
    return { used: total, source: "google_directory" };
  } catch (err) {
    const e = err as { code?: number; status?: number; httpStatus?: number; message?: string };
    const status = e.httpStatus ?? e.code ?? e.status;
    const isForbidden = status === 403 || /not authorized/i.test(e.message ?? "") || /forbidden/i.test(e.message ?? "");
    if (isForbidden && adminAccountId) {
      logger.warn(
        { adminAccountId, message: e.message },
        "users.list denied by workspace ACL — falling back to local DB count",
      );
      const used = await prisma.orderUser.count({
        where: { adminAccountId, status: { not: "deleted" } },
      });
      return { used, source: "local_db" };
    }
    throw err;
  }
}

export async function syncAdminLicense(adminId: string): Promise<{
  used: number;
  free: number;
  total: number;
  source: "google_directory" | "local_db";
}> {
  const admin = await prisma.adminAccount.findUnique({ where: { id: adminId } });
  if (!admin) throw new NotFoundError("Admin account");

  const { used, source } = await fetchUsedLicenseCount(
    admin.impersonationEmail,
    skuFor(admin),
    adminId,
  );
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

  await prisma.adminAccount.update({
    where: { id: adminId },
    data: { licenseSyncedAt: new Date() },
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
