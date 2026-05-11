import type { Request, Response } from "express";
import { z } from "zod";
import {
  getClient,
  getClientByDomain,
  getClientSummary,
  listClients,
  softDeleteClient,
  updateClient,
} from "./client.service.js";
import { writeAudit } from "../audit/audit.service.js";

const listSchema = z.object({
  status: z.enum(["active", "suspended", "cancelled", "pending_cancel", "transferred"]).optional(),
  search: z.string().optional(),
  assignedAdminId: z.string().uuid().optional(),
  limit: z.coerce.number().int().min(1).max(500).optional(),
  offset: z.coerce.number().int().min(0).optional(),
});

const updateSchema = z.object({
  fullName: z.string().min(1).optional(),
  companyName: z.string().optional(),
  phone: z.string().optional(),
  notes: z.string().optional(),
});

export async function listClientsController(req: Request, res: Response): Promise<void> {
  const q = listSchema.parse(req.query);
  res.json(await listClients(q));
}

export async function getClientController(req: Request, res: Response): Promise<void> {
  const client = await getClient(req.params.id!);
  res.json(client);
}

export async function getClientSummaryController(
  req: Request,
  res: Response,
): Promise<void> {
  const summary = await getClientSummary(req.params.id!);
  res.json(summary);
}

export async function lookupByDomainController(req: Request, res: Response): Promise<void> {
  const domain = String(req.query.domain ?? "");
  if (!domain) {
    res.status(400).json({ error: "domain query param required" });
    return;
  }
  const result = await getClientByDomain(domain);
  res.json(result);
}

export async function updateClientController(req: Request, res: Response): Promise<void> {
  const data = updateSchema.parse(req.body);
  const client = await updateClient(req.params.id!, data);
  await writeAudit({
    eventType: "client.updated",
    actorType: "staff",
    actorId: req.user?.sub,
    actorEmail: req.user?.email,
    targetType: "client",
    targetId: client.id,
    targetLabel: client.primaryDomain,
    payload: data,
    ip: req.ip,
  });
  res.json(client);
}

const deleteSchema = z.object({ force: z.boolean().optional() });

export async function softDeleteClientController(req: Request, res: Response): Promise<void> {
  const { force } = deleteSchema.parse(req.body ?? {});
  const result = await softDeleteClient(req.params.id!, force ?? false);
  await writeAudit({
    eventType: "client.cancelled",
    actorType: "staff",
    actorId: req.user?.sub,
    actorEmail: req.user?.email,
    targetType: "client",
    targetId: req.params.id!,
    payload: { force, ...result },
    severity: result.activeOrders > 0 || result.activeUsers > 0 ? "warning" : "info",
  });
  if (!result.ok) {
    res.status(409).json(result);
    return;
  }
  res.json(result);
}
