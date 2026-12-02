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

export async function refreshLicenseStatusView(): Promise<void> {
  await prisma.$executeRawUnsafe(
    `REFRESH MATERIALIZED VIEW CONCURRENTLY current_license_status`,
  );
}

export type CurrentLicenseStatusRow = {
  admin_account_id: string;
  snapshot_time: Date;
  total_licenses: number;
  used_licenses: number;
  free_licenses: number;
};
