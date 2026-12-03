import { prisma, refreshLicenseStatusView } from "../../lib/database.js";
import { callGoogleApi } from "../../lib/googleApiClient.js";
import { logger } from "../../lib/logger.js";
import { config } from "../../lib/config.js";
import { ConflictError, NotFoundError, PoolAccessError } from "../../lib/errors.js";
import { notificationQueue } from "../../lib/queues.js";
import {
  classifyAccessError,
  countSeats,
  isRecycledPool,
  POOL_CHANGED_HANDS,
  type ListedAccount,
  type PoolIdentity,
} from "../admins/poolOperator.js";
import { READY_FOR_NEW_CLIENT_SQL } from "../admins/poolSql.js";

/**
 * The order domains of any client on a pool that are not cancelled or removed, as far
 * as the seat count needs them: only a recycled pool flagged idle can be idle (see
 * isIdleRecycledPool), so every other pool gets 0 without a query.
 */
export async function liveOrderDomainsForSeats(pool: PoolIdentity & { id: string }): Promise<number> {
  if (pool.isPlaceholder !== true || !isRecycledPool(pool)) return 0;
  return prisma.orderDomain.count({
    where: { adminAccountId: pool.id, status: { not: "cancelled" }, removedAt: null },
  });
}

/**
 * Counts the users in a pool's workspace (Google Directory users.list), including
 * users created outside our system.
 *   accounts   — every account in Google, ours included
 *   used       — seats in use: every account except those whose seat is for sale (a
 *                legacy placeholder, and our operator on an idle recycled pool of 2 or
 *                more seats; see takesSoldSeat). While a client is placed or cancelled
 *                our operator holds a real seat; once the client holds a recycled pool
 *                our operator is deleted, so this is the client's users.
 *   otherUsers — the client's users: every account that is not ours (on a client pool the
 *                client's admin the system runs through is one of them)
 *   storedOtherUsers — what the sync stores as the pool's user count (countSeats: a
 *                legacy pool's stored count leaves the account it runs through out, as
 *                before rule 9)
 * opts.liveOrderDomains: the pool's live order domains (liveOrderDomainsForSeats); left
 * out, Google's accounts and the idle flag alone decide whether the pool is idle.
 * Google ids are read too: an account at our operator's address counts as ours only with
 * our operator's id, and our operator a hand-over deleted a moment ago, which Google's list
 * can still show, is not counted (countSeats).
 *
 * Failures are not hidden. A pool whose admin no longer works used to fall back to
 * our own order_users count (often 0), which saved it as "synced, every seat free"
 * and made order auto-pick choose it first.
 */
export async function fetchUsedLicenseCount(
  pool: PoolIdentity,
  opts: { liveOrderDomains?: number } = {},
): Promise<{ accounts: number; used: number; otherUsers: number; storedOtherUsers: number; source: "google_directory" }> {
  const listed: ListedAccount[] = [];
  let pageToken: string | undefined;
  do {
    const res = await callGoogleApi(pool.impersonationEmail, async ({ directory }) =>
      directory.users.list({
        customer: "my_customer",
        maxResults: 500,
        pageToken,
        fields: "users(primaryEmail,id),nextPageToken",
      }),
    );
    for (const u of res.data.users ?? []) listed.push({ email: u.primaryEmail, id: u.id });
    pageToken = res.data.nextPageToken ?? undefined;
  } while (pageToken);
  const { accounts, used, otherUsers, storedOtherUsers } = countSeats(pool, listed, opts.liveOrderDomains ?? 0);
  return { accounts, used, otherUsers, storedOtherUsers, source: "google_directory" };
}

type SyncResult = {
  used: number;
  free: number;
  total: number;
  source: "google_directory" | "local_db";
};

/**
 * Count a pool's seats in Google and save them (a license snapshot) with the pool's
 * access state. What was read through an account the pool no longer runs through is
 * never saved: a hand-over or a hand-back switches the pool's account and then deletes
 * the old one, so a sync that read through it would otherwise write "admin missing" on
 * a working pool, or a count from before the switch. The pool is then read again, once,
 * through its new account.
 */
export async function syncAdminLicense(adminId: string): Promise<SyncResult> {
  for (let attempt = 0; ; attempt++) {
    const result = await syncThroughRunAs(adminId);
    if (result !== "moved") return result;
    if (attempt >= 1) throw new ConflictError(POOL_CHANGED_HANDS);
    logger.info({ adminAccountId: adminId }, "license sync: the pool changed hands while it was read; reading it again");
  }
}

async function syncThroughRunAs(adminId: string): Promise<SyncResult | "moved"> {
  const admin = await prisma.adminAccount.findUnique({ where: { id: adminId } });
  if (!admin) throw new NotFoundError("Admin account");
  // Writes below happen only while the pool still runs through the account that read it.
  const stillRunAs = { id: adminId, impersonationEmail: admin.impersonationEmail };
  const liveOrderDomains = await liveOrderDomainsForSeats(admin);

  let counted: Awaited<ReturnType<typeof fetchUsedLicenseCount>>;
  try {
    counted = await fetchUsedLicenseCount(admin, { liveOrderDomains });
  } catch (e) {
    // Record why the pool can't be reached; a pool we can't reach is never "synced".
    const { status, message } = classifyAccessError(e);
    const saved = await prisma.adminAccount.updateMany({
      where: stillRunAs,
      data: { accessStatus: status, accessCheckedAt: new Date(), accessError: message },
    });
    if (saved.count === 0) return "moved";
    if (status !== "error") throw new PoolAccessError(status, message);
    throw e;
  }
  const source = counted.source;
  // Seats for sale are not "used" (see fetchUsedLicenseCount): a legacy placeholder
  // super-admin on an idle pool, and an idle recycled pool's operator, which is
  // deleted when the next client is handed the pool.
  const used = counted.used;
  const free = Math.max(0, admin.totalLicenses - used);

  const now = new Date();
  const saved = await prisma.$transaction(
    async (tx) => {
      const r = await tx.adminAccount.updateMany({
        where: stillRunAs,
        data: {
          licenseSyncedAt: now,
          accessStatus: "ok",
          accessCheckedAt: now,
          accessError: null,
          // a legacy pool's stored count stays as it was before rule 9 (storedAsOurs)
          workspaceUserCount: counted.storedOtherUsers,
        },
      });
      if (r.count === 0) return false;
      await tx.licenseSnapshot.create({
        data: {
          adminAccountId: adminId,
          totalLicenses: admin.totalLicenses,
          usedLicenses: used,
          freeLicenses: free,
          source: "api_sync",
        },
      });
      return true;
    },
    { maxWait: 10_000, timeout: 30_000 },
  );
  if (!saved) return "moved";

  // Refresh the materialized view so subsequent dashboard reads see fresh data.
  // We await this so the API response only returns once the dashboard will
  // show updated values. One index probe per pool (about 60 ms for 1,600 pools);
  // syncs running at the same time share one refresh (refreshLicenseStatusView).
  await refreshLicenseStatusView().catch((err) =>
    logger.warn({ err }, "license view refresh failed after single sync"),
  );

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

/**
 * Seat totals for the License inventory. A free seat is not always for sale: one pool
 * holds one client, so seats a client holds but doesn't use (a 5-seat pool with 3 users)
 * are never offered to another client, and old-style pools take no new client at all.
 * So the totals split free seats in two:
 * - freeForNewClients: every seat of the pools New Order offers a new domain
 *   (READY_FOR_NEW_CLIENT_SQL). Each such pool holds only our admin, whose seat is
 *   freed when the client comes, so all its purchased seats are for sale.
 * - unusedNotForSale: free seats in every other pool.
 */
export async function getLicenseSummary() {
  const rows = await prisma.$queryRaw<Array<{
    total_admins: bigint;
    total_capacity: bigint;
    total_used: bigint;
    total_free: bigint;
    ready_pools: bigint;
    free_for_new_clients: bigint;
    unused_not_for_sale: bigint;
    critical: bigint;
    low: bigint;
    healthy: bigint;
  }>>`
    SELECT
      COUNT(*)::bigint AS total_admins,
      COALESCE(SUM(s.total_licenses), 0)::bigint AS total_capacity,
      COALESCE(SUM(s.used_licenses), 0)::bigint AS total_used,
      COALESCE(SUM(s.free_licenses), 0)::bigint AS total_free,
      COUNT(*) FILTER (WHERE r.ready)::bigint AS ready_pools,
      COALESCE(SUM(a.total_licenses) FILTER (WHERE r.ready), 0)::bigint AS free_for_new_clients,
      COALESCE(SUM(s.free_licenses) FILTER (WHERE NOT r.ready), 0)::bigint AS unused_not_for_sale,
      COUNT(*) FILTER (WHERE s.free_licenses <= 2)::bigint AS critical,
      COUNT(*) FILTER (WHERE s.free_licenses BETWEEN 3 AND 5)::bigint AS low,
      COUNT(*) FILTER (WHERE s.free_licenses >= 6)::bigint AS healthy
    FROM admin_accounts a
    LEFT JOIN current_license_status s ON s.admin_account_id = a.id
    CROSS JOIN LATERAL (SELECT COALESCE(${READY_FOR_NEW_CLIENT_SQL}, false) AS ready) r
    WHERE a.status = 'active'
  `;

  const r = rows[0]!;
  return {
    totalAdmins: Number(r.total_admins),
    totalCapacity: Number(r.total_capacity),
    totalUsed: Number(r.total_used),
    totalFree: Number(r.total_free),
    readyPools: Number(r.ready_pools),
    freeForNewClients: Number(r.free_for_new_clients),
    unusedNotForSale: Number(r.unused_not_for_sale),
    critical: Number(r.critical),
    low: Number(r.low),
    healthy: Number(r.healthy),
  };
}

export async function refreshAllLicenseSnapshots(): Promise<void> {
  await refreshLicenseStatusView();
  logger.info("license_status materialized view refreshed");
}
