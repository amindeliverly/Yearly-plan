import type { Request, Response } from "express";
import { z } from "zod";
import {
  createSubscription,
  listSubscriptions,
  renewSubscription,
} from "./subscription.service.js";
import { writeAudit } from "../audit/audit.service.js";

const createSchema = z.object({
  entityType: z.enum(["admin_account", "client"]),
  entityId: z.string().uuid(),
  subscriptionType: z.string().min(1),
  skuId: z.string().optional(),
  seatsPurchased: z.number().int().min(1),
  billingCycle: z.enum(["monthly", "yearly"]).optional(),
  startDate: z.coerce.date(),
  endDate: z.coerce.date(),
  costPerSeat: z.number().min(0).optional(),
  currency: z.string().length(3).optional(),
  autoRenew: z.boolean().optional(),
  notes: z.string().optional(),
});

const listSchema = z.object({
  entityType: z.enum(["admin_account", "client"]).optional(),
  entityId: z.string().uuid().optional(),
  status: z.enum(["active", "expired", "cancelled", "pending_renewal"]).optional(),
  upcomingDays: z.coerce.number().int().min(1).max(365).optional(),
  limit: z.coerce.number().int().min(1).max(500).optional(),
  offset: z.coerce.number().int().min(0).optional(),
});

export async function createController(req: Request, res: Response): Promise<void> {
  const data = createSchema.parse(req.body);
  const sub = await createSubscription(data);
  await writeAudit({
    eventType: "subscription.created",
    actorType: "staff",
    actorId: req.user?.sub,
    actorEmail: req.user?.email,
    targetType: "subscription",
    targetId: sub.id,
    payload: data,
    ip: req.ip,
  });
  res.status(201).json(sub);
}

export async function listController(req: Request, res: Response): Promise<void> {
  const q = listSchema.parse(req.query);
  res.json(await listSubscriptions(q));
}

export async function renewController(req: Request, res: Response): Promise<void> {
  const sub = await renewSubscription(req.params.id!);
  await writeAudit({
    eventType: "subscription.renewed",
    actorType: "staff",
    actorId: req.user?.sub,
    actorEmail: req.user?.email,
    targetType: "subscription",
    targetId: sub.id,
    payload: { renewalDate: sub.renewalDate },
    ip: req.ip,
  });
  res.json(sub);
}
