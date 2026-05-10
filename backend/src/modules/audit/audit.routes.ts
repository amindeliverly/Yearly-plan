import { Router } from "express";
import { z } from "zod";
import { listAuditLogs } from "./audit.service.js";
import { requireAuth, requireRole } from "../auth/auth.middleware.js";
import { asyncHandler } from "../../lib/asyncHandler.js";

export const auditRouter = Router();

const querySchema = z.object({
  eventType: z.string().optional(),
  actorEmail: z.string().optional(),
  targetType: z.string().optional(),
  targetId: z.string().optional(),
  adminAccountId: z.string().optional(),
  severity: z.enum(["info", "warning", "error", "critical"]).optional(),
  from: z.coerce.date().optional(),
  to: z.coerce.date().optional(),
  limit: z.coerce.number().int().min(1).max(500).optional(),
  offset: z.coerce.number().int().min(0).optional(),
});

auditRouter.get(
  "/",
  requireAuth,
  requireRole("support"),
  asyncHandler(async (req, res) => {
    const q = querySchema.parse(req.query);
    const result = await listAuditLogs(q);
    res.json(result);
  }),
);
