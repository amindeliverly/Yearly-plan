import type { Request, Response } from "express";
import { z } from "zod";
import {
  createEmployee,
  deactivateEmployee,
  deleteEmployee,
  getEmployee,
  listEmployees,
  updateEmployee,
} from "./employees.service.js";
import { writeAudit } from "../audit/audit.service.js";

const listSchema = z.object({
  search: z.string().optional(),
  active: z.enum(["true", "false"]).optional(),
});

export async function listEmployeesController(req: Request, res: Response): Promise<void> {
  const q = listSchema.parse(req.query);
  const items = await listEmployees({
    search: q.search,
    active: q.active === undefined ? undefined : q.active === "true",
  });
  res.json({ items });
}

export async function getEmployeeController(req: Request, res: Response): Promise<void> {
  const e = await getEmployee(req.params.id!);
  res.json(e);
}

const createSchema = z.object({
  fullName: z.string().min(1),
  email: z.string().email(),
  phone: z.string().optional(),
  role: z.string().optional(),
  joinedAt: z.string().optional(),
  notes: z.string().optional(),
});

export async function createEmployeeController(req: Request, res: Response): Promise<void> {
  const data = createSchema.parse(req.body);
  const e = await createEmployee(data);
  await writeAudit({
    eventType: "employee.created",
    actorType: "staff",
    actorId: req.user?.sub,
    actorEmail: req.user?.email,
    targetType: "employee",
    targetId: e.id,
    targetLabel: e.email,
    payload: { fullName: e.fullName, role: e.role },
    severity: "info",
    ip: req.ip,
  });
  res.status(201).json(e);
}

const updateSchema = z.object({
  fullName: z.string().min(1).optional(),
  email: z.string().email().optional(),
  phone: z.string().nullable().optional(),
  role: z.string().nullable().optional(),
  isActive: z.boolean().optional(),
  joinedAt: z.string().nullable().optional(),
  notes: z.string().nullable().optional(),
});

export async function updateEmployeeController(req: Request, res: Response): Promise<void> {
  const data = updateSchema.parse(req.body);
  const e = await updateEmployee(req.params.id!, data);
  await writeAudit({
    eventType: "employee.updated",
    actorType: "staff",
    actorId: req.user?.sub,
    actorEmail: req.user?.email,
    targetType: "employee",
    targetId: e.id,
    targetLabel: e.email,
    payload: data,
    severity: "info",
    ip: req.ip,
  });
  res.json(e);
}

export async function deactivateEmployeeController(req: Request, res: Response): Promise<void> {
  const e = await deactivateEmployee(req.params.id!);
  await writeAudit({
    eventType: "employee.deactivated",
    actorType: "staff",
    actorId: req.user?.sub,
    actorEmail: req.user?.email,
    targetType: "employee",
    targetId: e.id,
    targetLabel: e.email,
    severity: "info",
    ip: req.ip,
  });
  res.json(e);
}

export async function deleteEmployeeController(req: Request, res: Response): Promise<void> {
  const e = await getEmployee(req.params.id!);
  await deleteEmployee(e.id);
  await writeAudit({
    eventType: "employee.deleted",
    actorType: "staff",
    actorId: req.user?.sub,
    actorEmail: req.user?.email,
    targetType: "employee",
    targetId: e.id,
    targetLabel: e.email,
    severity: "warning",
    ip: req.ip,
  });
  res.status(204).send();
}
