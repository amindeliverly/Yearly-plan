import type { Request, Response } from "express";
import {
  getCurrentLicenseStatus,
  getLicenseSnapshotHistory,
  getLicenseSummary,
  syncAdminLicense,
} from "./license.service.js";
import { licenseSyncQueue } from "../../lib/queues.js";
import { prisma } from "../../lib/database.js";
import { writeAudit } from "../audit/audit.service.js";

export async function getStatusController(req: Request, res: Response): Promise<void> {
  const status = await getCurrentLicenseStatus(req.params.id!);
  res.json(status ?? { admin_account_id: req.params.id, free_licenses: null });
}

export async function getHistoryController(req: Request, res: Response): Promise<void> {
  const limit = Number(req.query.limit ?? 50);
  const history = await getLicenseSnapshotHistory(req.params.id!, limit);
  res.json(history);
}

export async function syncOneController(req: Request, res: Response): Promise<void> {
  const result = await syncAdminLicense(req.params.id!);
  await writeAudit({
    eventType: "license.synced",
    actorType: "staff",
    actorId: req.user?.sub,
    actorEmail: req.user?.email,
    targetType: "admin_account",
    targetId: req.params.id!,
    adminAccountId: req.params.id!,
    payload: result,
    ip: req.ip,
  });
  res.json(result);
}

export async function syncAllController(req: Request, res: Response): Promise<void> {
  const admins = await prisma.adminAccount.findMany({
    where: { status: "active" },
    select: { id: true },
  });
  await licenseSyncQueue.addBulk(
    admins.map((a) => ({
      name: "sync-one",
      data: { adminAccountId: a.id },
      opts: { attempts: 3, backoff: { type: "exponential", delay: 1000 } },
    })),
  );
  await writeAudit({
    eventType: "license.sync.bulk_triggered",
    actorType: "staff",
    actorId: req.user?.sub,
    actorEmail: req.user?.email,
    payload: { count: admins.length },
    ip: req.ip,
  });
  res.json({ enqueued: admins.length });
}

export async function summaryController(_req: Request, res: Response): Promise<void> {
  const summary = await getLicenseSummary();
  res.json(summary);
}
