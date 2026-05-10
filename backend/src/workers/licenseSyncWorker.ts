import { Worker } from "bullmq";
import cron from "node-cron";
import { redis } from "../lib/redis.js";
import { logger } from "../lib/logger.js";
import { config } from "../lib/config.js";
import { prisma } from "../lib/database.js";
import {
  refreshAllLicenseSnapshots,
  syncAdminLicense,
} from "../modules/licenses/license.service.js";
import { licenseSyncQueue, QUEUE_NAMES } from "../lib/queues.js";

const worker = new Worker(
  QUEUE_NAMES.licenseSync,
  async (job) => {
    const { adminAccountId } = job.data as { adminAccountId: string };
    logger.info({ adminAccountId, jobId: job.id }, "license sync job started");
    const result = await syncAdminLicense(adminAccountId);
    return result;
  },
  {
    connection: redis,
    concurrency: 50,
  },
);

worker.on("completed", (job) => {
  logger.debug({ jobId: job.id }, "license sync completed");
});

worker.on("failed", (job, err) => {
  logger.error({ jobId: job?.id, err }, "license sync failed");
});

// Refresh materialized view every 5 minutes
setInterval(() => {
  refreshAllLicenseSnapshots().catch((err) =>
    logger.error({ err }, "license view refresh failed"),
  );
}, 5 * 60 * 1000);

// Cron: schedule full sweep
cron.schedule(config.LICENSE_SYNC_CRON, async () => {
  logger.info("scheduled license sync sweep starting");
  const admins = await prisma.adminAccount.findMany({
    where: { status: "active" },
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

logger.info({ cron: config.LICENSE_SYNC_CRON }, "license sync worker started");

process.on("SIGTERM", async () => {
  logger.info("license sync worker shutting down");
  await worker.close();
  process.exit(0);
});
