import { Worker } from "bullmq";
import cron from "node-cron";
import { redis } from "../lib/redis.js";
import { logger } from "../lib/logger.js";
import { config } from "../lib/config.js";
import { QUEUE_NAMES } from "../lib/queues.js";
import { broadcastToRule } from "../modules/notifications/notification.service.js";
import { getUpcomingRenewals } from "../modules/subscriptions/subscription.service.js";
import { prisma } from "../lib/database.js";

const worker = new Worker(
  QUEUE_NAMES.notification,
  async (job) => {
    if (job.name === "low-license") {
      const data = job.data as {
        adminAccountId: string;
        domain: string;
        free: number;
        threshold: number;
      };
      // Every license sweep (every 30 min) re-enqueues this for each low admin,
      // so alert at most once per admin per 24h (logged-but-suppressed counts too).
      const recentlyAlerted = await prisma.notificationLog.findFirst({
        where: {
          entityType: "admin_account",
          entityId: data.adminAccountId,
          subject: { startsWith: "Low license alert" },
          sentAt: { gte: new Date(Date.now() - 24 * 3600 * 1000) },
        },
        select: { id: true },
      });
      if (recentlyAlerted) return;
      await broadcastToRule(
        "low_license_threshold",
        `Low license alert — ${data.domain}`,
        `Admin account ${data.domain} has only ${data.free} free license(s) remaining (threshold ${data.threshold}).`,
        { entityType: "admin_account", entityId: data.adminAccountId },
      );
    }
  },
  { connection: redis, concurrency: 10 },
);

worker.on("failed", (job, err) =>
  logger.error({ jobId: job?.id, err }, "notification job failed"),
);

// Renewal reminder daily cron
cron.schedule(config.RENEWAL_REMINDER_CRON, async () => {
  logger.info("renewal reminder cron starting");

  const days30 = await getUpcomingRenewals(30);
  for (const sub of days30) {
    const recently = await prisma.notificationLog.findFirst({
      where: {
        entityId: sub.id,
        sentAt: { gte: new Date(Date.now() - 86400 * 1000) },
      },
    });
    if (recently) continue;

    const label =
      sub.entityType === "client"
        ? `Client subscription ${sub.id}`
        : `Admin account subscription ${sub.id}`;

    await broadcastToRule(
      "renewal_reminder",
      `${label} renews on ${sub.renewalDate.toISOString().slice(0, 10)}`,
      `Subscription ${sub.subscriptionType} for ${sub.entityType} ${sub.entityId} is up for renewal on ${sub.renewalDate.toISOString().slice(0, 10)}.`,
      { entityType: sub.entityType, entityId: sub.id },
    );
  }

  // Higher priority for admin accounts at 60 / 30 / 7 days
  for (const days of [60, 30, 7]) {
    const all = await prisma.subscription.findMany({
      where: {
        entityType: "admin_account",
        status: "active",
        renewalDate: {
          gte: new Date(Date.now() + (days - 1) * 86400 * 1000),
          lte: new Date(Date.now() + days * 86400 * 1000),
        },
      },
    });
    for (const sub of all) {
      await broadcastToRule(
        "renewal_reminder",
        `[CRITICAL] Admin account renewal in ${days} days`,
        `Admin account subscription ${sub.id} renews on ${sub.renewalDate.toISOString().slice(0, 10)} — ${days} days remaining. ~20 clients depend on this.`,
        { entityType: "admin_account", entityId: sub.id },
      );
    }
  }

  logger.info("renewal reminder cron complete");
});

logger.info({ cron: config.RENEWAL_REMINDER_CRON }, "notification worker started");

process.on("SIGTERM", async () => {
  await worker.close();
  process.exit(0);
});
