import { PrismaClient } from "@prisma/client";
import { logger } from "./logger.js";

// Prisma's default pool is 2 x CPUs + 1: only 5 connections on the 2-vCPU VPS. The
// worker runs license syncs (10 at a time), audits (4), provisioning and domain
// checks in one process, so it sets DB_CONNECTION_LIMIT to a larger pool. A
// connection_limit already written in DATABASE_URL wins.
function datasourceUrl(): string | undefined {
  const url = process.env.DATABASE_URL;
  const limit = process.env.DB_CONNECTION_LIMIT;
  if (!url || !limit || /[?&]connection_limit=/.test(url)) return undefined;
  return `${url}${url.includes("?") ? "&" : "?"}connection_limit=${encodeURIComponent(limit)}`;
}
const pooledUrl = datasourceUrl();

export const prisma = new PrismaClient({
  ...(pooledUrl ? { datasources: { db: { url: pooledUrl } } } : {}),
  log: [
    { emit: "event", level: "warn" },
    { emit: "event", level: "error" },
  ],
});

prisma.$on("warn", (e) => logger.warn({ prisma: e }, "prisma warning"));
prisma.$on("error", (e) => logger.error({ prisma: e }, "prisma error"));

// One refresh of the license view at a time per process. Every license sync asks for
// one, and the worker runs 10 syncs at once (about 1,600 pools every 30 minutes), so the
// refreshes used to queue up in Postgres, each holding a connection. A caller that asks
// while a refresh runs shares the one run right after it. That refresh starts after the
// caller asked, so the view then includes what the caller wrote.
let refreshRunning: Promise<void> | null = null;
let refreshNext: Promise<void> | null = null;

export function refreshLicenseStatusView(): Promise<void> {
  if (!refreshRunning) {
    refreshRunning = prisma
      .$executeRawUnsafe(`REFRESH MATERIALIZED VIEW CONCURRENTLY current_license_status`)
      .then(() => undefined)
      .finally(() => {
        refreshRunning = null;
      });
    return refreshRunning;
  }
  refreshNext ??= refreshRunning
    .catch(() => undefined)
    .then(() => {
      refreshNext = null;
      return refreshLicenseStatusView();
    });
  return refreshNext;
}

export type CurrentLicenseStatusRow = {
  admin_account_id: string;
  snapshot_time: Date;
  total_licenses: number;
  used_licenses: number;
  free_licenses: number;
};
