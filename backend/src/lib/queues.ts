import { Queue, QueueEvents } from "bullmq";
import { redis } from "./redis.js";

export const QUEUE_NAMES = {
  provision: "provision",
  deprovision: "deprovision",
  transfer: "transfer",
  licenseSync: "license-sync",
  notification: "notification",
  poolAudit: "pool-audit",
} as const;

// Default retention for every job. Without it BullMQ keeps every finished job
// forever: the 30-min license sweep (~1.6k admins) grew Redis to 6.4 GB and it
// could no longer start on the VPS. Per-job opts still override these.
const defaultJobOptions = {
  removeOnComplete: { age: 24 * 3600, count: 2000 },
  removeOnFail: { age: 7 * 24 * 3600, count: 5000 },
};
const queueOpts = { connection: redis, defaultJobOptions };

export const provisionQueue = new Queue(QUEUE_NAMES.provision, queueOpts);
export const deprovisionQueue = new Queue(QUEUE_NAMES.deprovision, queueOpts);
export const transferQueue = new Queue(QUEUE_NAMES.transfer, queueOpts);
export const licenseSyncQueue = new Queue(QUEUE_NAMES.licenseSync, queueOpts);
export const notificationQueue = new Queue(QUEUE_NAMES.notification, queueOpts);
export const poolAuditQueue = new Queue(QUEUE_NAMES.poolAudit, queueOpts);

export const provisionQueueEvents = new QueueEvents(QUEUE_NAMES.provision, { connection: redis });
export const deprovisionQueueEvents = new QueueEvents(QUEUE_NAMES.deprovision, { connection: redis });
