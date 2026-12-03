import type { Request, Response } from "express";
import { z } from "zod";
import {
  createOrder,
  getOrder,
  latestOrderForClient,
  listOrders,
  searchByDomains,
  updateOrder,
} from "./order.service.js";
import { enqueueOrderProvisioning } from "./orderProvisioningEngine.js";
import { getOrderProgress } from "./orderProgress.service.js";
import { scheduleStripeNewOrder } from "../billing/billing-lifecycle.service.js";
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

  // Sales context
  platform: z.string().optional(),
  groupName: z.string().optional(),
  groupLink: z.string().optional(),
  dealClosedById: z.string().uuid().optional(),

  // Billing
  paymentMethod: z.enum(["stripe", "manual"]).optional(),
  manualPaymentGateway: z.enum(["bank", "wise", "others"]).optional(),
  manualBillingInfo: z.string().optional(),
  manuallyPaid: z.boolean().optional(),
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
  // For Stripe orders, set the new-order lifecycle timers (auto-suspend +7d, auto-delete +9d).
  // Manual orders don't auto-suspend — staff acts from the dashboard alerts.
  if (order.paymentMethod === "stripe" && !data.manuallyPaid) {
    await scheduleStripeNewOrder(order.id);
  }

  // Auto-enqueue for provisioning
  const enqueue = await enqueueOrderProvisioning(order.id, req.user?.sub, req.user?.email);
  res.status(202).json({ order, jobId: enqueue.jobId });
}

const listOrdersSchema = z.object({
  clientId: z.string().uuid().optional(),
  status: z
    .enum([
      "pending",
      "provisioning",
      "active",
      "partially_active",
      "suspended",
      "pending_delete",
      "cancelled",
      "deleted",
      "expired",
    ])
    .optional(),
  paymentMethod: z.enum(["stripe", "manual"]).optional(),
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

/** What is done, running or waiting for each domain of the order, and what happened (polled by its page). */
export async function getOrderProgressController(req: Request, res: Response): Promise<void> {
  res.json(await getOrderProgress(req.params.id!));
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

export async function latestOrderForClientController(
  req: Request,
  res: Response,
): Promise<void> {
  const order = await latestOrderForClient(req.params.clientId!);
  res.json({ order });
}

const updateOrderSchema = z.object({
  paymentMethod: z.enum(["stripe", "manual"]).optional(),
  manualPaymentGateway: z.enum(["bank", "wise", "others"]).nullable().optional(),
  manualBillingInfo: z.string().nullable().optional(),
  manuallyPaid: z.boolean().optional(),
  platform: z.string().nullable().optional(),
  groupName: z.string().nullable().optional(),
  groupLink: z.string().nullable().optional(),
  dealClosedById: z.string().uuid().nullable().optional(),
  notes: z.string().nullable().optional(),
});

export async function updateOrderController(req: Request, res: Response): Promise<void> {
  const data = updateOrderSchema.parse(req.body);
  const order = await updateOrder(req.params.id!, data);
  await writeAudit({
    eventType: "order.updated",
    actorType: "staff",
    actorId: req.user?.sub,
    actorEmail: req.user?.email,
    targetType: "order",
    targetId: order.id,
    targetLabel: order.orderNumber,
    payload: data,
    ip: req.ip,
  });
  res.json(order);
}
