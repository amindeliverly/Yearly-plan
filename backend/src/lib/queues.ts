import { Queue, QueueEvents } from "bullmq";
import { redis } from "./redis.js";

export const QUEUE_NAMES = {
  provision: "provision",
  deprovision: "deprovision",
  transfer: "transfer",
  licenseSync: "license-sync",
  notification: "notification",
} as const;

export const provisionQueue = new Queue(QUEUE_NAMES.provision, { connection: redis });
export const deprovisionQueue = new Queue(QUEUE_NAMES.deprovision, { connection: redis });
export const transferQueue = new Queue(QUEUE_NAMES.transfer, { connection: redis });
export const licenseSyncQueue = new Queue(QUEUE_NAMES.licenseSync, { connection: redis });
export const notificationQueue = new Queue(QUEUE_NAMES.notification, { connection: redis });

export const provisionQueueEvents = new QueueEvents(QUEUE_NAMES.provision, { connection: redis });
export const deprovisionQueueEvents = new QueueEvents(QUEUE_NAMES.deprovision, { connection: redis });
