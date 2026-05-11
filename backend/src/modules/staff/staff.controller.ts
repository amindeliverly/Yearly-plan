import type { Request, Response } from "express";
import { z } from "zod";
import {
  createStaff,
  deactivateStaff,
  getStaff,
  listStaff,
  updateStaff,
} from "./staff.service.js";
import { writeAudit } from "../audit/audit.service.js";
import { ForbiddenError } from "../../lib/errors.js";

const ROLES = ["super_admin", "admin", "support", "read_only"] as const;

const listSchema = z.object({
  search: z.string().optional(),
  role: z.enum(ROLES).optional(),
  active: z.enum(["true", "false"]).optional(),
});

export async function listStaffController(req: Request, res: Response): Promise<void> {
  const q = listSchema.parse(req.query);
  const items = await listStaff({
    search: q.search,
    role: q.role,
    active: q.active === undefined ? undefined : q.active === "true",
  });
  res.json({ items });
}

export async function getStaffController(req: Request, res: Response): Promise<void> {
  const s = await getStaff(req.params.id!);
  res.json(s);
}

const createSchema = z.object({
  email: z.string().email(),
  fullName: z.string().optional(),
  role: z.enum(ROLES),
});

export async function createStaffController(req: Request, res: Response): Promise<void> {
  const data = createSchema.parse(req.body);
  const s = await createStaff(data);
  await writeAudit({
    eventType: "staff.created",
    actorType: "staff",
    actorId: req.user?.sub,
    actorEmail: req.user?.email,
    targetType: "staff",
    targetId: s.id,
    targetLabel: s.email,
    payload: { role: s.role },
    severity: "warning",
    ip: req.ip,
  });
  res.status(201).json(s);
}

const updateSchema = z.object({
  fullName: z.string().nullable().optional(),
  role: z.enum(ROLES).optional(),
  isActive: z.boolean().optional(),
});

export async function updateStaffController(req: Request, res: Response): Promise<void> {
  if (!req.user) throw new ForbiddenError();
  const data = updateSchema.parse(req.body);
  const s = await updateStaff(req.params.id!, data, req.user.sub);
  await writeAudit({
    eventType: "staff.updated",
    actorType: "staff",
    actorId: req.user.sub,
    actorEmail: req.user.email,
    targetType: "staff",
    targetId: s.id,
    targetLabel: s.email,
    payload: data,
    severity: data.role !== undefined || data.isActive !== undefined ? "warning" : "info",
    ip: req.ip,
  });
  res.json(s);
}

export async function deactivateStaffController(req: Request, res: Response): Promise<void> {
  if (!req.user) throw new ForbiddenError();
  const s = await deactivateStaff(req.params.id!, req.user.sub);
  await writeAudit({
    eventType: "staff.deactivated",
    actorType: "staff",
    actorId: req.user.sub,
    actorEmail: req.user.email,
    targetType: "staff",
    targetId: s.id,
    targetLabel: s.email,
    severity: "warning",
    ip: req.ip,
  });
  res.json(s);
}
