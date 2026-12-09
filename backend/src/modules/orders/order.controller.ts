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
import { replaceDomainMx, retryDomainRecords } from "./domainRecords.service.js";
import {
  cancelOrder,
  cancelOrderDomain,
  cancelOrderUser,
} from "./orderCancellation.service.js";
import { BULK_CANCEL_MAX, previewBulkCancel } from "./bulkCancel.service.js";
import { writeAudit } from "../audit/audit.service.js";
import { prisma } from "../../lib/database.js";
import { NotFoundError } from "../../lib/errors.js";
import { LEGACY_SETTINGS_ACCOUNT_ID } from "../../lib/dns/accounts.js";

const userInputSchema = z.object({
  emailPrefix: z.string().min(1).regex(/^[a-z0-9._-]+$/i, "Invalid email prefix"),
  fullName: z.string().min(1),
  password: z.string().min(8).optional(),
});

// A DnsAccount id: a uuid, or the fixed id of the account imported from the old Settings key.
const dnsAccountIdSchema = z
  .string()
  .refine((v) => v === LEGACY_SETTINGS_ACCOUNT_ID || z.string().uuid().safeParse(v).success, {
    message: "Not a DNS account id",
  });

const domainInputSchema = z.object({
  domain: z.string().min(3),
  users: z.array(userInputSchema).min(1),
  adminAccountId: z.string().uuid().optional(),
  // null or absent: the order's DNS account
  dnsAccountId: dnsAccountIdSchema.nullable().optional(),
});

export const createOrderSchema = z.object({
  clientId: z.string().uuid().optional(),
  newClient: z
    .object({
      fullName: z.string().min(1),
      email: z.string().email(),
      companyName: z.string().optional(),
      phone: z.string().optional(),
    })
    .optional(),
  // the plan lives on the order website; absent = the default plan
  subscriptionType: z.string().trim().min(1).optional(),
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
  // found or created by name (empty = none); labels the order only
  projectName: z.string().trim().max(120).optional(),
  // the order's reference on the order website (empty = none); unique
  externalId: z
    .string()
    .trim()
    .max(100)
    .optional()
    .transform((v) => v || undefined),

  // DNS account for the verification records (null or absent = auto-detect per domain)
  dnsAccountId: dnsAccountIdSchema.nullable().optional(),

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
      ...(data.projectName ? { projectName: data.projectName } : {}),
      ...(data.externalId ? { externalId: data.externalId } : {}),
      ...(data.dnsAccountId ? { dnsAccountId: data.dnsAccountId } : {}),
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

/** Staff confirm an MX conflict: the other MX listed are replaced by Google's. Answers the domain's records. */
export async function replaceDomainMxController(req: Request, res: Response): Promise<void> {
  const records = await replaceDomainMx(req.params.orderId!, req.params.domainId!, { actorEmail: req.user?.email });
  res.json({ records });
}

/** One records pass for the domain now (every record checked again). Answers the domain's records. */
export async function retryDomainRecordsController(req: Request, res: Response): Promise<void> {
  const records = await retryDomainRecords(req.params.orderId!, req.params.domainId!, { actorEmail: req.user?.email });
  res.json({ records });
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

// Exactly one scope: ticked orders, a client's orders, or a project's orders.
export const bulkCancelPreviewSchema = z.union([
  z.object({ orderIds: z.array(z.string().uuid()).min(1).max(BULK_CANCEL_MAX) }).strict(),
  z.object({ clientId: z.string().uuid() }).strict(),
  z.object({ projectId: z.string().uuid() }).strict(),
]);

/** What a bulk cancel would cancel and leave out (read only; the cancel is each order's own). */
export async function bulkCancelPreviewController(req: Request, res: Response): Promise<void> {
  res.json(await previewBulkCancel(bulkCancelPreviewSchema.parse(req.body)));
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
