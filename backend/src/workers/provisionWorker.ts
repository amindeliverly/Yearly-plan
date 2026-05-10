import { Worker } from "bullmq";
import { redis } from "../lib/redis.js";
import { logger } from "../lib/logger.js";
import { QUEUE_NAMES } from "../lib/queues.js";
import { executeProvisionJob } from "../modules/provisioning/provisioningEngine.js";
import { executeDeprovisionJob } from "../modules/provisioning/deprovisioningEngine.js";
import { executeTransferJob } from "../modules/transfer/transfer.service.js";
import { executeOrderProvisioning } from "../modules/orders/orderProvisioningEngine.js";
import { prisma } from "../lib/database.js";

const provisionWorker = new Worker(
  QUEUE_NAMES.provision,
  async (job) => {
    const data = job.data as { jobId: string; orderId?: string };
    logger.info({ jobId: data.jobId, bullId: job.id, name: job.name }, "provision job starting");
    if (job.name === "order-provision" && data.orderId) {
      await executeOrderProvisioning(data.orderId);
      await prisma.provisioningJob.update({
        where: { id: data.jobId },
        data: { status: "completed", completedAt: new Date() },
      });
      return;
    }
    await executeProvisionJob(data.jobId);
  },
  { connection: redis, concurrency: 10 },
);

const deprovisionWorker = new Worker(
  QUEUE_NAMES.deprovision,
  async (job) => {
    const { jobId } = job.data as { jobId: string };
    logger.info({ jobId, bullId: job.id }, "deprovision job starting");
    await executeDeprovisionJob(jobId);
  },
  { connection: redis, concurrency: 10 },
);

const transferWorker = new Worker(
  QUEUE_NAMES.transfer,
  async (job) => {
    const { jobId } = job.data as { jobId: string };
    logger.info({ jobId, bullId: job.id }, "transfer job starting");
    await executeTransferJob(jobId);
  },
  { connection: redis, concurrency: 5 },
);

for (const [name, w] of [
  ["provision", provisionWorker],
  ["deprovision", deprovisionWorker],
  ["transfer", transferWorker],
] as const) {
  w.on("completed", (job) =>
    logger.info({ name, jobId: job.id }, `${name} job completed`),
  );
  w.on("failed", (job, err) =>
    logger.error({ name, jobId: job?.id, err }, `${name} job failed`),
  );
}

logger.info("provision/deprovision/transfer workers started");

process.on("SIGTERM", async () => {
  logger.info("provision worker shutting down");
  await Promise.all([
    provisionWorker.close(),
    deprovisionWorker.close(),
    transferWorker.close(),
  ]);
  process.exit(0);
});
