import { Router, type Request, type Response } from "express";
import { z } from "zod";
import { requireAuth, requireRole } from "../auth/auth.middleware.js";
import { asyncHandler } from "../../lib/asyncHandler.js";
import { longRunning } from "../../lib/consoleJobs.js";
import { writeAudit } from "../audit/audit.service.js";
import { auditPool, enqueuePoolAudits, getAuditSummary, getPoolWorkspace } from "./poolAudit.service.js";
import { adoptPools } from "./adopt.service.js";
import { saveLiveToRecords } from "./reconcile.service.js";

export const poolAuditRouter = Router();
poolAuditRouter.use(requireAuth);

const runSchema = z.object({
  adminIds: z.array(z.string().uuid()).max(5000).optional(),
  scope: z.enum(["all", "problems", "unchecked"]).optional(),
});

const adoptSchema = z.object({
  adminIds: z.array(z.string().uuid()).max(5000).optional(),
  dryRun: z.boolean().optional(),
});

const saveLiveSchema = z.object({
  dryRun: z.boolean().optional(),
});

/** Counts per access status, empty pools, and queue progress. */
poolAuditRouter.get(
  "/summary",
  requireRole("read_only"),
  asyncHandler(async (_req: Request, res: Response) => {
    res.json(await getAuditSummary());
  }),
);

/** Queue audits for the given pools, or for a scope (all / problems / unchecked). */
poolAuditRouter.post(
  "/run",
  requireRole("admin"),
  asyncHandler(async (req: Request, res: Response) => {
    const body = runSchema.parse(req.body ?? {});
    const result = await enqueuePoolAudits({ adminIds: body.adminIds, scope: body.scope ?? "all" });
    await writeAudit({
      eventType: "admin_pools.audit_queued",
      actorType: "staff",
      actorId: req.user?.sub,
      actorEmail: req.user?.email,
      payload: { scope: body.adminIds?.length ? "selected" : body.scope ?? "all", ...result },
    });
    res.status(202).json(result);
  }),
);

/** Stored audit (domains, admins, users) for one pool. */
poolAuditRouter.get(
  "/pools/:id",
  requireRole("read_only"),
  asyncHandler(async (req: Request, res: Response) => {
    res.json(await getPoolWorkspace(req.params.id!));
  }),
);

/** Audit one pool right now and return the fresh result. */
poolAuditRouter.post(
  "/pools/:id/run",
  requireRole("support"),
  longRunning("pool-audit", async (req: Request) => {
    await auditPool(req.params.id!);
    return { body: await getPoolWorkspace(req.params.id!) };
  }),
);

/**
 * "Save live data": re-read one pool's workspace, then make our records match it
 * (import its users when it has no records yet; otherwise add, rename and remove
 * order users and fix the seat counts). No Google writes. dryRun (the default)
 * only returns what would change; the real run is audited by the service.
 */
poolAuditRouter.post(
  "/pools/:id/save-live",
  requireRole("admin"),
  longRunning("save-live", async (req: Request) => {
    const body = saveLiveSchema.parse(req.body ?? {});
    const report = await saveLiveToRecords(req.params.id!, {
      dryRun: body.dryRun !== false,
      actor: { actorId: req.user?.sub, actorEmail: req.user?.email, ip: req.ip },
    });
    return { body: report };
  }),
);

/**
 * Record clients already living in audited pools as clients + orders (no Google
 * writes). dryRun (the default) only returns the plan.
 */
poolAuditRouter.post(
  "/adopt",
  requireRole("admin"),
  longRunning("adopt", async (req: Request) => {
    const body = adoptSchema.parse(req.body ?? {});
    const report = await adoptPools({
      adminIds: body.adminIds,
      dryRun: body.dryRun !== false,
      actor: { actorId: req.user?.sub, actorEmail: req.user?.email },
    });
    return { body: report };
  }),
);
