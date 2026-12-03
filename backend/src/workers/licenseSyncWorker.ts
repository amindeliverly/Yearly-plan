import { UnrecoverableError, Worker } from "bullmq";
import cron from "node-cron";
import { redis } from "../lib/redis.js";
import { logger } from "../lib/logger.js";
import { config } from "../lib/config.js";
import { prisma } from "../lib/database.js";
import { PoolAccessError } from "../lib/errors.js";
import {
  refreshAllLicenseSnapshots,
  syncAdminLicense,
} from "../modules/licenses/license.service.js";
import { auditPool, type PoolAuditJobData } from "../modules/poolAudit/poolAudit.service.js";
import { adoptPools } from "../modules/poolAudit/adopt.service.js";
import { ACCESS_PROBLEMS, isRecycledPool } from "../modules/admins/poolOperator.js";
import { licenseSyncQueue, QUEUE_NAMES } from "../lib/queues.js";

const worker = new Worker(
  QUEUE_NAMES.licenseSync,
  async (job) => {
    const { adminAccountId } = job.data as { adminAccountId: string };
    logger.info({ adminAccountId, jobId: job.id }, "license sync job started");
    try {
      return await syncAdminLicense(adminAccountId);
    } catch (e) {
      // A pool we can't reach won't fix itself on retry; its status is already saved.
      if (e instanceof PoolAccessError) throw new UnrecoverableError(e.message);
      throw e;
    }
  },
  {
    connection: redis,
    // Each job needs database connections (snapshot, view refresh, status). The
    // worker's Prisma pool is small (5 on this VPS), so 50 parallel jobs mostly
    // timed out waiting for a connection and retried; 10 finishes the sweep faster.
    concurrency: 10,
  },
);

worker.on("completed", (job) => {
  logger.debug({ jobId: job.id }, "license sync completed");
});

worker.on("failed", (job, err) => {
  logger.error({ jobId: job?.id, err }, "license sync failed");
});

// Pool access audits (queued from the dashboard, and right after a pool is added).
// Read-only towards Google.
const auditWorker = new Worker(
  QUEUE_NAMES.poolAudit,
  async (job) => {
    const { adminAccountId, importAfter } = job.data as PoolAuditJobData;
    const r = await auditPool(adminAccountId);
    const result = { accessStatus: r.accessStatus, userCount: r.userCount };
    if (!importAfter) return result;

    // A pool just added: a client's own workspace has the users already in it recorded
    // as its client order (already paid), its admin too (rule 9), so its seats and records
    // match Google from day one. A pool of ours has nothing to record: the audit above
    // marked it available if it holds nothing but our admin (confirmAddedPoolEmpty).
    if (r.accessStatus === "error") {
      // A passing failure (network, quota): retry the job.
      throw new Error(`import after add: Google could not be read: ${r.accessError ?? "unknown error"}`);
    }
    if (r.accessStatus !== "ok") {
      logger.warn({ adminAccountId, accessStatus: r.accessStatus }, "import after add skipped: no API access");
      return { ...result, imported: 0 };
    }
    const pool = await prisma.adminAccount.findUnique({ where: { id: adminAccountId } });
    let imported = 0;
    if (pool && isRecycledPool(pool)) {
      logger.info({ adminAccountId }, "import after add: a pool of ours, nothing to import");
    } else if (!r.userCount) {
      logger.info({ adminAccountId }, "import after add: no users, nothing to import");
    } else {
      const report = await adoptPools({
        adminIds: [adminAccountId],
        dryRun: false,
        actor: { actorEmail: "system: import after add" },
      });
      logger.info(
        { adminAccountId, orders: report.orders, users: report.users, skipped: report.skipped },
        "import after add finished",
      );
      imported = report.users;
    }
    // The seat count too, so the pool's seats show from day one (best effort: the sync
    // sweep counts it later anyway).
    await syncAdminLicense(adminAccountId).catch((err) =>
      logger.warn({ err, adminAccountId }, "license sync after add failed"),
    );
    return { ...result, imported };
  },
  { connection: redis, concurrency: 4 },
);

auditWorker.on("failed", (job, err) => {
  logger.error({ jobId: job?.id, err }, "pool audit failed");
});

// Refresh materialized view every 5 minutes
setInterval(() => {
  refreshAllLicenseSnapshots().catch((err) =>
    logger.error({ err }, "license view refresh failed"),
  );
}, 5 * 60 * 1000);

// Cron: schedule full sweep. Pools the last check found unreachable are retried
// once a day (DWD can take hours to apply; a client can restore an admin), and a
// dashboard audit re-checks them any time.
cron.schedule(config.LICENSE_SYNC_CRON, async () => {
  logger.info("scheduled license sync sweep starting");
  const dayAgo = new Date(Date.now() - 24 * 3600 * 1000);
  const admins = await prisma.adminAccount.findMany({
    where: {
      status: "active",
      OR: [
        { accessStatus: null },
        { accessStatus: { notIn: ACCESS_PROBLEMS } },
        { accessCheckedAt: { lt: dayAgo } },
      ],
    },
    select: { id: true },
  });
  await licenseSyncQueue.addBulk(
    admins.map((a) => ({
      name: "sync-one",
      data: { adminAccountId: a.id },
      opts: { attempts: 3, backoff: { type: "exponential", delay: 2000 } },
    })),
  );
  logger.info({ count: admins.length }, "license sync sweep enqueued");
});

logger.info({ cron: config.LICENSE_SYNC_CRON }, "license sync + pool audit worker started");

process.on("SIGTERM", async () => {
  logger.info("license sync worker shutting down");
  await Promise.all([worker.close(), auditWorker.close()]);
  process.exit(0);
});
