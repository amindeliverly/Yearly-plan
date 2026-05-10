import { Router } from "express";
import { z } from "zod";
import { prisma } from "../../lib/database.js";
import { requireAuth, requireRole } from "../auth/auth.middleware.js";
import { asyncHandler } from "../../lib/asyncHandler.js";

export const notificationRouter = Router();
notificationRouter.use(requireAuth);

const ruleSchema = z.object({
  ruleType: z.enum(["low_license_threshold", "renewal_reminder", "job_failure"]),
  thresholdValue: z.number().int().optional(),
  daysBefore: z.number().int().optional(),
  channels: z.object({ email: z.boolean().optional(), slack: z.boolean().optional() }),
  recipients: z.array(z.string()),
  isActive: z.boolean().optional(),
});

notificationRouter.get(
  "/rules",
  requireRole("admin"),
  asyncHandler(async (_req, res) => {
    const rules = await prisma.notificationRule.findMany();
    res.json(rules);
  }),
);

notificationRouter.post(
  "/rules",
  requireRole("super_admin"),
  asyncHandler(async (req, res) => {
    const data = ruleSchema.parse(req.body);
    const rule = await prisma.notificationRule.create({ data });
    res.status(201).json(rule);
  }),
);

notificationRouter.patch(
  "/rules/:id",
  requireRole("super_admin"),
  asyncHandler(async (req, res) => {
    const data = ruleSchema.partial().parse(req.body);
    const rule = await prisma.notificationRule.update({
      where: { id: req.params.id! },
      data,
    });
    res.json(rule);
  }),
);

notificationRouter.get(
  "/log",
  requireRole("admin"),
  asyncHandler(async (req, res) => {
    const limit = Math.min(Number(req.query.limit ?? 100), 500);
    const log = await prisma.notificationLog.findMany({
      orderBy: { sentAt: "desc" },
      take: limit,
    });
    res.json(log);
  }),
);
