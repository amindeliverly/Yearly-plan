import type { Request, Response } from "express";
import { z } from "zod";
import { createOrder, getOrder, listOrders, searchByDomains } from "./order.service.js";
import { enqueueOrderProvisioning } from "./orderProvisioningEngine.js";
import { regenerateToken, verifyOrderDomain } from "./domainVerify.service.js";
import {
  cancelOrder,
  cancelOrderDomain,
  cancelOrderUser,
} from "./orderCancellation.service.js";
import { writeAudit } from "../audit/audit.service.js";
import { prisma } from "../../lib/database.js";
import { NotFoundError } from "../../lib/errors.js";

const userInputSchema = z.object({
  emailPrefix: z.string().min(1).regex(/^[a-z0-9._-]+$/i, "Invalid email prefix"),
  fullName: z.string().min(1),
  password: z.string().min(8).optional(),
});

const domainInputSchema = z.object({
  domain: z.string().min(3),
  users: z.array(userInputSchema).min(1),
  adminAccountId: z.string().uuid().optional(),
});

const createOrderSchema = z.object({
  clientId: z.string().uuid().optional(),
  newClient: z
    .object({
      fullName: z.string().min(1),
      email: z.string().email(),
      companyName: z.string().optional(),
      phone: z.string().optional(),
    })
    .optional(),
  subscriptionType: z.string().min(1),
  billingCycle: z.enum(["monthly", "yearly"]).optional(),
  costPerSeat: z.number().min(0).optional(),
  currency: z.string().length(3).optional(),
  startDate: z.coerce.date().optional(),
  notes: z.string().optional(),
  domains: z.array(domainInputSchema).min(1),
});

export async function createOrderController(req: Request, res: Response): Promise<void> {
  const data = createOrderSchema.parse(req.body);
  const order = await createOrder(data);
  await writeAudit({
    eventType: "order.created",
    actorType: "staff",
    actorId: req.user?.sub,
    actorEmail: req.user?.email,
    targetType: "order",
    targetId: order.id,
    targetLabel: order.orderNumber,
    payload: {
      domains: data.domains.length,
      seats: data.domains.reduce((s, d) => s + d.users.length, 0),
    },
    ip: req.ip,
  });
  // Auto-enqueue for provisioning
  const enqueue = await enqueueOrderProvisioning(order.id, req.user?.sub, req.user?.email);
  res.status(202).json({ order, jobId: enqueue.jobId });
}

const listOrdersSchema = z.object({
  clientId: z.string().uuid().optional(),
  status: z
    .enum(["pending", "provisioning", "active", "partially_active", "cancelled", "expired"])
    .optional(),
  search: z.string().optional(),
  limit: z.coerce.number().int().min(1).max(500).optional(),
  offset: z.coerce.number().int().min(0).optional(),
});

export async function listOrdersController(req: Request, res: Response): Promise<void> {
  const q = listOrdersSchema.parse(req.query);
  const result = await listOrders(q);
  res.json(result);
}

export async function getOrderController(req: Request, res: Response): Promise<void> {
  const order = await getOrder(req.params.id!);
  res.json(order);
}

const searchSchema = z.object({
  domains: z.array(z.string()).min(1).max(500),
});

export async function searchByDomainsController(req: Request, res: Response): Promise<void> {
  const { domains } = searchSchema.parse(req.body);
  const result = await searchByDomains(domains);
  res.json(result);
}

export async function verifyDomainController(req: Request, res: Response): Promise<void> {
  const result = await verifyOrderDomain(req.params.domainId!, req.user?.email);
  res.json(result);
}

export async function regenerateTokenController(req: Request, res: Response): Promise<void> {
  const token = await regenerateToken(req.params.domainId!);
  await writeAudit({
    eventType: "order_domain.token_regenerated",
    actorType: "staff",
    actorId: req.user?.sub,
    actorEmail: req.user?.email,
    targetType: "order_domain",
    targetId: req.params.domainId!,
  });
  res.json({ token });
}

export async function retryOrderController(req: Request, res: Response): Promise<void> {
  const order = await prisma.order.findUnique({ where: { id: req.params.id! } });
  if (!order) throw new NotFoundError("Order");
  const enqueue = await enqueueOrderProvisioning(order.id, req.user?.sub, req.user?.email);
  res.json({ jobId: enqueue.jobId });
}

export async function cancelOrderController(req: Request, res: Response): Promise<void> {
  const result = await cancelOrder(req.params.id!, {
    actorId: req.user?.sub,
    actorEmail: req.user?.email,
  });
  res.json(result);
}

export async function cancelOrderDomainController(req: Request, res: Response): Promise<void> {
  const result = await cancelOrderDomain(req.params.domainId!, {
    actorId: req.user?.sub,
    actorEmail: req.user?.email,
  });
  res.json(result);
}

export async function cancelOrderUserController(req: Request, res: Response): Promise<void> {
  const result = await cancelOrderUser(req.params.userId!, {
    actorId: req.user?.sub,
    actorEmail: req.user?.email,
  });
  res.json(result);
}
