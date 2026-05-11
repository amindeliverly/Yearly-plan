import { prisma } from "../../lib/database.js";
import { ConflictError, NotFoundError, CapacityError } from "../../lib/errors.js";
import type {
  OrderStatus,
  BillingCycle,
  PaymentMethod,
  ManualPaymentGateway,
  Prisma,
} from "@prisma/client";

/**
 * Reusable order-number generator: ORD-YYYY-NNNN
 */
async function nextOrderNumber(): Promise<string> {
  const year = new Date().getFullYear();
  const prefix = `ORD-${year}-`;
  const last = await prisma.order.findFirst({
    where: { orderNumber: { startsWith: prefix } },
    orderBy: { orderNumber: "desc" },
    select: { orderNumber: true },
  });
  const lastNum = last ? parseInt(last.orderNumber.slice(prefix.length), 10) : 0;
  return `${prefix}${String(lastNum + 1).padStart(4, "0")}`;
}

export interface OrderUserInput {
  emailPrefix: string;
  fullName: string;
  /** Optional permanent password — if provided, user won't be forced to change at first login. */
  password?: string;
}

export interface OrderDomainInput {
  domain: string;
  users: OrderUserInput[];
  adminAccountId?: string; // optional manual override; auto-pick if absent
}

export interface CreateOrderInput {
  // Client — either existing or new
  clientId?: string;
  newClient?: {
    fullName: string;
    email: string;
    companyName?: string;
    phone?: string;
  };

  // Order metadata
  subscriptionType: string;
  billingCycle?: BillingCycle;
  costPerSeat?: number;
  currency?: string;
  startDate?: Date;
  notes?: string;

  // Sales context
  platform?: string;
  groupName?: string;
  groupLink?: string;
  dealClosedById?: string;

  // Billing
  paymentMethod?: PaymentMethod;
  manualPaymentGateway?: ManualPaymentGateway;
  manualBillingInfo?: string;
  manuallyPaid?: boolean;

  // Composition
  domains: OrderDomainInput[];

  // For audit
  initiatedBy?: string;
  initiatedByEmail?: string;
}

/**
 * Build the order shell + nested rows. Does NOT call Google APIs — that's
 * done by the worker. Performs upfront validation and admin-pool selection.
 */
export async function createOrder(input: CreateOrderInput) {
  // Resolve client
  let clientId = input.clientId;
  if (!clientId) {
    if (!input.newClient) {
      throw new Error("Either clientId or newClient is required");
    }
    const existing = await prisma.client.findUnique({
      where: { email: input.newClient.email.toLowerCase() },
    });
    if (existing) {
      clientId = existing.id;
    } else {
      const created = await prisma.client.create({
        data: {
          fullName: input.newClient.fullName,
          email: input.newClient.email.toLowerCase(),
          companyName: input.newClient.companyName,
          phone: input.newClient.phone,
          status: "active",
        },
      });
      clientId = created.id;
    }
  }

  // Validate domains. Reuse is allowed ONLY if the existing active order for
  // that domain belongs to the same client — in that case we pin the new
  // order's domain to the same admin pool. Different-client reuse stays
  // blocked (a Google domain can only live in one workspace).
  //
  // For same-client reuse we also carry forward verification status + Google
  // domain id so the new order doesn't make the client re-do DNS for a
  // domain they already control.
  const reusedDomainInfo = new Map<
    string,
    {
      verificationStatus: "unverified" | "pending_dns" | "verifying" | "verified" | "failed";
      verifiedAt: Date | null;
      googleDomainId: string | null;
    }
  >();

  for (const d of input.domains) {
    const lowerDomain = d.domain.toLowerCase();
    const existing = await prisma.orderDomain.findFirst({
      where: {
        domain: lowerDomain,
        removedAt: null,
        status: { not: "cancelled" },
      },
      include: {
        order: { select: { clientId: true, orderNumber: true } },
      },
    });
    if (existing) {
      if (existing.order.clientId !== clientId) {
        throw new ConflictError(
          `Domain ${d.domain} is already in use by another client (order ${existing.order.orderNumber}). Domains cannot be shared across clients.`,
        );
      }
      // Same client — auto-pin to the existing admin pool so Google stays
      // consistent (a workspace owns the domain). Reject if staff manually
      // picked a different pool.
      if (existing.adminAccountId) {
        if (d.adminAccountId && d.adminAccountId !== existing.adminAccountId) {
          throw new ConflictError(
            `Domain ${d.domain} is already on a different admin pool (from order ${existing.order.orderNumber}). New users for this domain must use the same admin pool.`,
          );
        }
        d.adminAccountId = existing.adminAccountId;
      }
      reusedDomainInfo.set(lowerDomain, {
        verificationStatus: existing.verificationStatus,
        verifiedAt: existing.verifiedAt,
        googleDomainId: existing.googleDomainId,
      });
    }
    if (d.users.length === 0) {
      throw new Error(`Domain ${d.domain} must have at least 1 user`);
    }
  }

  // Validate user emails are unique within the request
  const allEmails = new Set<string>();
  for (const d of input.domains) {
    for (const u of d.users) {
      const e = `${u.emailPrefix.toLowerCase()}@${d.domain.toLowerCase()}`;
      if (allEmails.has(e)) {
        throw new ConflictError(`Duplicate email in order: ${e}`);
      }
      allEmails.add(e);
    }
  }

  // Admin assignment per domain.
  //   - If staff manually picked an adminAccountId for a domain, validate it.
  //   - Otherwise, auto-pick the active pool with most free licenses.
  // Within one order, the same pool can be reused if it has enough capacity.
  const allAdmins = await prisma.$queryRaw<Array<{ id: string; free: number; status: string }>>`
    SELECT a.id, COALESCE(s.free_licenses, a.total_licenses)::int AS free, a.status::text AS status
    FROM admin_accounts a
    LEFT JOIN current_license_status s ON s.admin_account_id = a.id
    ORDER BY free DESC
  `;
  const remainingByAdmin = new Map<string, number>();
  const adminStatus = new Map<string, string>();
  for (const a of allAdmins) {
    remainingByAdmin.set(a.id, a.free);
    adminStatus.set(a.id, a.status);
  }

  const adminAssignments = new Map<string, string>();

  // Step A: process domains where staff manually picked a pool — these get priority
  for (const d of input.domains) {
    if (!d.adminAccountId) continue;
    const seatsNeeded = d.users.length;
    if (adminStatus.get(d.adminAccountId) !== "active") {
      throw new ConflictError(
        `Selected admin pool for ${d.domain} is not active.`,
      );
    }
    const free = remainingByAdmin.get(d.adminAccountId);
    if (free === undefined) {
      throw new NotFoundError(`Selected admin pool for ${d.domain}`);
    }
    if (free < seatsNeeded) {
      throw new CapacityError(
        `Selected admin pool has ${free} free license(s), but ${d.domain} needs ${seatsNeeded}.`,
      );
    }
    adminAssignments.set(d.domain.toLowerCase(), d.adminAccountId);
    remainingByAdmin.set(d.adminAccountId, free - seatsNeeded);
  }

  // Step B: auto-pick for the rest, biggest seat-need first for best fit
  const remaining = input.domains
    .filter((d) => !d.adminAccountId)
    .sort((a, b) => b.users.length - a.users.length);
  for (const d of remaining) {
    const seatsNeeded = d.users.length;
    const pick = [...remainingByAdmin.entries()]
      .filter(([id, free]) => adminStatus.get(id) === "active" && free >= seatsNeeded)
      .sort((a, b) => b[1] - a[1])[0];
    if (!pick) {
      throw new CapacityError(
        `No admin pool has ${seatsNeeded} free licenses for domain ${d.domain}. Increase capacity or add a new admin pool.`,
      );
    }
    adminAssignments.set(d.domain.toLowerCase(), pick[0]);
    remainingByAdmin.set(pick[0], pick[1] - seatsNeeded);
  }

  // Compute order totals & dates
  const totalSeats = input.domains.reduce((sum, d) => sum + d.users.length, 0);
  const startDate = input.startDate ?? new Date();
  const endDate = addPeriod(startDate, input.billingCycle ?? "yearly");

  const orderNumber = await nextOrderNumber();

  // Create everything in one transaction
  const order = await prisma.$transaction(async (tx) => {
    const o = await tx.order.create({
      data: {
        orderNumber,
        clientId: clientId!,
        subscriptionType: input.subscriptionType,
        billingCycle: input.billingCycle ?? "yearly",
        totalSeats,
        costPerSeat: input.costPerSeat,
        currency: input.currency ?? "USD",
        startDate,
        endDate,
        renewalDate: endDate,
        status: "pending",
        notes: input.notes,
        platform: input.platform,
        groupName: input.groupName,
        groupLink: input.groupLink,
        dealClosedById: input.dealClosedById,
        paymentMethod: input.paymentMethod ?? "stripe",
        manualPaymentGateway: input.manualPaymentGateway,
        manualBillingInfo: input.manualBillingInfo,
        manuallyPaid: input.manuallyPaid ?? false,
        manuallyPaidAt: input.manuallyPaid ? new Date() : null,
      },
    });

    for (const d of input.domains) {
      const domainLower = d.domain.toLowerCase();
      const adminId = adminAssignments.get(domainLower)!;
      const reused = reusedDomainInfo.get(domainLower);
      const od = await tx.orderDomain.create({
        data: {
          orderId: o.id,
          domain: domainLower,
          adminAccountId: adminId,
          seatsRequested: d.users.length,
          status: "pending_provision",
          // Carry verification forward when same client reuses a domain
          verificationStatus: reused?.verificationStatus ?? "unverified",
          verifiedAt: reused?.verifiedAt ?? null,
          googleDomainId: reused?.googleDomainId ?? null,
        },
      });
      for (const u of d.users) {
        const emailPrefix = u.emailPrefix.toLowerCase();
        const email = `${emailPrefix}@${domainLower}`;
        const [givenName, ...familyParts] = u.fullName.trim().split(/\s+/);
        await tx.orderUser.create({
          data: {
            orderId: o.id,
            orderDomainId: od.id,
            adminAccountId: adminId,
            emailPrefix,
            email,
            fullName: u.fullName,
            givenName: givenName ?? "User",
            familyName: familyParts.join(" ") || "User",
            tempPassword: u.password ?? null,
            passwordIsPermanent: !!u.password,
            status: "pending",
          },
        });
      }
    }

    return o;
  });

  return order;
}

function addPeriod(d: Date, cycle: BillingCycle): Date {
  const out = new Date(d);
  if (cycle === "yearly") out.setFullYear(out.getFullYear() + 1);
  else out.setMonth(out.getMonth() + 1);
  return out;
}

export interface ListOrdersQuery {
  clientId?: string;
  status?: OrderStatus;
  paymentMethod?: PaymentMethod;
  search?: string;
  limit?: number;
  offset?: number;
}

export async function listOrders(q: ListOrdersQuery = {}) {
  const limit = Math.min(q.limit ?? 50, 500);
  const offset = q.offset ?? 0;
  const where: Prisma.OrderWhereInput = {
    ...(q.clientId && { clientId: q.clientId }),
    ...(q.status && { status: q.status }),
    ...(q.paymentMethod && { paymentMethod: q.paymentMethod }),
    ...(q.search && {
      OR: [
        { orderNumber: { contains: q.search, mode: "insensitive" } },
        { client: { fullName: { contains: q.search, mode: "insensitive" } } },
        { client: { email: { contains: q.search, mode: "insensitive" } } },
        { client: { companyName: { contains: q.search, mode: "insensitive" } } },
        { domains: { some: { domain: { contains: q.search.toLowerCase() } } } },
      ],
    }),
  };

  const [items, total] = await Promise.all([
    prisma.order.findMany({
      where,
      include: {
        client: { select: { id: true, fullName: true, email: true, companyName: true } },
        domains: {
          select: {
            id: true,
            domain: true,
            seatsRequested: true,
            status: true,
            verificationStatus: true,
            adminAccount: { select: { id: true, displayName: true, domain: true } },
          },
        },
        _count: { select: { users: true } },
      },
      orderBy: { createdAt: "desc" },
      take: limit,
      skip: offset,
    }),
    prisma.order.count({ where }),
  ]);

  return { items, total, limit, offset };
}

export async function getOrder(id: string) {
  const order = await prisma.order.findUnique({
    where: { id },
    include: {
      client: true,
      dealClosedBy: { select: { id: true, fullName: true, email: true, role: true } },
      domains: {
        include: {
          adminAccount: { select: { id: true, displayName: true, domain: true, impersonationEmail: true } },
          users: { orderBy: { emailPrefix: "asc" } },
        },
        orderBy: { domain: "asc" },
      },
    },
  });
  if (!order) throw new NotFoundError("Order");
  return order;
}

/**
 * Used by the order form when an existing client is selected — pulls their
 * latest order to prefill subscription type + cost per seat.
 */
export async function latestOrderForClient(clientId: string) {
  const order = await prisma.order.findFirst({
    where: { clientId, status: { notIn: ["deleted"] } },
    orderBy: { createdAt: "desc" },
    select: {
      subscriptionType: true,
      costPerSeat: true,
      currency: true,
      paymentMethod: true,
      platform: true,
    },
  });
  return order;
}

/**
 * Partial update — used to change payment method, manual billing fields,
 * or mark manually paid. Does NOT change order composition or status.
 */
export interface UpdateOrderInput {
  paymentMethod?: PaymentMethod;
  manualPaymentGateway?: ManualPaymentGateway | null;
  manualBillingInfo?: string | null;
  manuallyPaid?: boolean;
  platform?: string | null;
  groupName?: string | null;
  groupLink?: string | null;
  dealClosedById?: string | null;
  notes?: string | null;
}

export async function updateOrder(id: string, data: UpdateOrderInput) {
  const order = await prisma.order.findUnique({ where: { id } });
  if (!order) throw new NotFoundError("Order");

  const manuallyPaidChanged =
    data.manuallyPaid !== undefined && data.manuallyPaid !== order.manuallyPaid;

  return prisma.order.update({
    where: { id },
    data: {
      ...(data.paymentMethod !== undefined && { paymentMethod: data.paymentMethod }),
      ...(data.manualPaymentGateway !== undefined && {
        manualPaymentGateway: data.manualPaymentGateway,
      }),
      ...(data.manualBillingInfo !== undefined && {
        manualBillingInfo: data.manualBillingInfo,
      }),
      ...(data.manuallyPaid !== undefined && { manuallyPaid: data.manuallyPaid }),
      ...(manuallyPaidChanged && {
        manuallyPaidAt: data.manuallyPaid ? new Date() : null,
      }),
      ...(data.platform !== undefined && { platform: data.platform }),
      ...(data.groupName !== undefined && { groupName: data.groupName }),
      ...(data.groupLink !== undefined && { groupLink: data.groupLink }),
      ...(data.dealClosedById !== undefined && { dealClosedById: data.dealClosedById }),
      ...(data.notes !== undefined && { notes: data.notes }),
    },
  });
}

/**
 * Multi-domain search: paste a list of domains, get back which order/client/admin
 * each one belongs to.
 */
export async function searchByDomains(domains: string[]) {
  const lower = domains.map((d) => d.trim().toLowerCase()).filter(Boolean);
  if (lower.length === 0) return [];

  const matches = await prisma.orderDomain.findMany({
    where: { domain: { in: lower } },
    include: {
      order: {
        include: {
          client: { select: { id: true, fullName: true, email: true, companyName: true } },
        },
      },
      adminAccount: {
        select: { id: true, displayName: true, domain: true, impersonationEmail: true },
      },
      users: { select: { id: true, email: true, status: true } },
    },
    orderBy: [{ domain: "asc" }, { createdAt: "desc" }],
  });

  // Reorganize by domain (one domain may have multiple historical entries)
  const grouped = lower.map((d) => {
    const items = matches.filter((m) => m.domain === d);
    return { domain: d, found: items.length > 0, matches: items };
  });
  return grouped;
}
