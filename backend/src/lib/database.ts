import { PrismaClient } from "@prisma/client";
import { logger } from "./logger.js";

export const prisma = new PrismaClient({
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
