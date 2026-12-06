import { prisma } from "../../lib/database.js";
import { ConflictError, NotFoundError, CapacityError, ValidationError } from "../../lib/errors.js";
import { describeAccount, dnsAccountRef, type DnsAccountRefData } from "../../lib/dns/refs.js";
import { listPoolCandidates, type PoolCandidate } from "../admins/poolEligibility.js";
import { poolCancelUnfinished } from "./orderCancellation.service.js";
import { sortRecords } from "./domainRecords.service.js";
import { operatorOnSubdomain } from "../admins/poolOperator.js";
import { findOrCreateProject } from "../projects/project.repo.js";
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
export async function nextOrderNumber(
  db: Pick<Prisma.TransactionClient, "order"> = prisma,
): Promise<string> {
  const year = new Date().getFullYear();
  const prefix = `ORD-${year}-`;
  const last = await db.order.findFirst({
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
  /** this domain's DNS account; null or absent = the order's choice */
  dnsAccountId?: string | null;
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

  // Order metadata (the plan lives on the order website; absent = DEFAULT_PLAN)
  subscriptionType?: string;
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
  /** found or created by name; labels the order (its pools are not stamped) */
  projectName?: string;
  /** the order's reference on the order website; unique across orders */
  externalId?: string;

  // DNS account for every domain's verification record (null/absent = auto-detect)
  dnsAccountId?: string | null;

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

/** The plan an order gets when the form sends none (plans live on the order website). */
export const DEFAULT_PLAN = "Google Workspace Business Starter";

/** One order per order-website reference: a second one names the order that has it. */
async function assertExternalIdFree(externalId: string): Promise<void> {
  const taken = await prisma.order.findFirst({
    where: { externalId: { equals: externalId, mode: "insensitive" } },
    select: { orderNumber: true },
  });
  if (taken) {
    throw new ConflictError(`External ID ${externalId} is already on order ${taken.orderNumber}`);
  }
}

/**
 * Build the order shell + nested rows. Does NOT call Google APIs — that's
 * done by the worker. Performs upfront validation and admin-pool selection.
 */
export async function createOrder(input: CreateOrderInput) {
  // Before anything is written (a new client included): a DNS account that is gone or
  // disabled would only fail later, when the verification record is published.
  await assertDnsAccountsUsable([input.dnsAccountId, ...input.domains.map((d) => d.dnsAccountId)]);
  if (input.externalId) await assertExternalIdFree(input.externalId);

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

  // Everything from here runs under one transaction-scoped lock shared by every
  // writer of pool placements (createOrder, adopt). Without it, two orders for two
  // new clients could read the same empty pool and both land in it.
  try {
    return await prisma.$transaction(
      async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(${POOL_PLACEMENT_LOCK})`;
        return placeOrder(tx, input, clientId!);
      },
      { maxWait: 10_000, timeout: 30_000 },
    );
  } catch (e) {
    // two orders sent at once with the same external ID: the unique index lets one in
    const err = e as { code?: string; meta?: { target?: unknown } };
    if (input.externalId && err.code === "P2002" && /external_?id/i.test(String(err.meta?.target ?? ""))) {
      await assertExternalIdFree(input.externalId);
    }
    throw e;
  }
}

/** Advisory-lock key serialising pool placement (createOrder and adopt). */
export const POOL_PLACEMENT_LOCK = 7_272_741;

/**
 * Every DNS account an order names must exist and be active (400 otherwise). The id of
 * the account imported from the old Settings key passes only once that row exists.
 */
export async function assertDnsAccountsUsable(ids: Array<string | null | undefined>): Promise<void> {
  const wanted = [...new Set(ids.filter((id): id is string => !!id))];
  if (wanted.length === 0) return;
  const rows = await prisma.dnsAccount.findMany({
    where: { id: { in: wanted } },
    select: { id: true, label: true, provider: true, active: true },
  });
  const byId = new Map(rows.map((r) => [r.id, r]));
  for (const id of wanted) {
    const a = byId.get(id);
    if (!a) {
      throw new ValidationError(
        "A DNS account chosen for this order no longer exists. Reload the page and pick another account, or use Auto-detect.",
      );
    }
    if (!a.active) {
      throw new ValidationError(
        `The DNS account ${describeAccount(dnsAccountRef(a))} is disabled. Enable it on the DNS accounts page, or pick another account.`,
      );
    }
  }
}

/**
 * The project named on New Order, found or created. It labels the ORDER only: the pools
 * the order takes are not stamped with it, because "Cancel project" acts on a project's
 * pools directly and would then reach a live client's domains outside the order-cancel
 * flow (hand-back / recycle).
 */
async function resolveOrderProject(tx: Prisma.TransactionClient, name: string | undefined) {
  if (!name?.trim()) return null;
  return findOrCreateProject(name, tx);
}

async function placeOrder(tx: Prisma.TransactionClient, input: CreateOrderInput, clientId: string) {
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
  // Domains this client already runs in a pool: they stay pinned to that pool.
  const pinnedDomains = new Set<string>();

  for (const d of input.domains) {
    const lowerDomain = d.domain.toLowerCase();
    const existing = await tx.orderDomain.findFirst({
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
      // Its removal is still running; when it finishes it deletes every user on the
      // domain, new ones included.
      if (existing.status === "cancelling") {
        throw new ConflictError(
          `${d.domain} is still being removed from its pool (order ${existing.order.orderNumber}). Wait for that to finish, then order it again.`,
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
        pinnedDomains.add(lowerDomain);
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

  // Admin assignment per domain. One pool holds one domain of one client: a NEW domain
  // goes only into an empty pool of ours that takes a new client (see poolEligibility),
  // and each new domain of this order into a pool of its own. A domain the client already
  // has (pinned above) stays in its pool. Staff picks are checked against the same rules.
  const candidates = await listPoolCandidates({ clientId }, tx);
  const candidateById = new Map(candidates.map((c) => [c.id, c]));
  const remainingByAdmin = new Map(candidates.map((c) => [c.id, c.freeLicenses]));
  /** pools given to a new domain of this order, with that domain */
  const claimedBy = new Map<string, string>();
  // Projects of the pools this client already uses: an empty pool from one of them
  // is preferred, and keeps its project label.
  const clientProjects = new Set(
    candidates.filter((c) => c.sameClient && c.projectName).map((c) => c.projectName!),
  );

  const adminAssignments = new Map<string, string>();

  // Step A: domains with a pool already set (staff's pick, or pinned by reuse)
  for (const d of input.domains) {
    if (!d.adminAccountId) continue;
    const domainLower = d.domain.toLowerCase();
    const seatsNeeded = d.users.length;
    const c = candidateById.get(d.adminAccountId);
    if (!c) {
      throw new ConflictError(`Selected admin pool for ${d.domain} is not active.`);
    }
    const pinned = pinnedDomains.has(domainLower);
    if (!pinned) {
      const taken = claimedBy.get(c.id);
      if (taken) {
        throw new ConflictError(
          `${c.displayName} is already picked for ${taken} in this order. Each new domain goes into a pool of its own: pick another pool for ${d.domain}.`,
        );
      }
      if (!c.eligible) throw new ConflictError(`${c.displayName} can't take ${d.domain}: ${c.reason}.`);
    }
    const free = remainingByAdmin.get(c.id) ?? 0;
    if (free < seatsNeeded) {
      throw new CapacityError(
        `Selected admin pool has ${free} free license(s), but ${d.domain} needs ${seatsNeeded}.`,
      );
    }
    adminAssignments.set(domainLower, c.id);
    remainingByAdmin.set(c.id, free - seatsNeeded);
    if (!pinned) claimedBy.set(c.id, d.domain);
  }

  // Step B: auto-pick for the rest, biggest seat-need first: each domain gets an empty
  // pool of its own, never one picked for another domain of this order, preferring the
  // client's own projects and the tightest fit, so big empty pools stay free for big
  // clients.
  const remaining = input.domains
    .filter((d) => !d.adminAccountId)
    .sort((a, b) => b.users.length - a.users.length);
  for (const d of remaining) {
    const seatsNeeded = d.users.length;
    const room = (c: PoolCandidate) => remainingByAdmin.get(c.id) ?? 0;
    const pick = candidates
      .filter((c) => c.eligible && !claimedBy.has(c.id) && room(c) >= seatsNeeded)
      .sort((a, b) => {
        const ap = a.projectName !== null && clientProjects.has(a.projectName);
        const bp = b.projectName !== null && clientProjects.has(b.projectName);
        if (ap !== bp) return Number(bp) - Number(ap);
        return room(a) - room(b) || a.displayName.localeCompare(b.displayName);
      })[0];
    if (!pick) {
      throw new CapacityError(
        `No empty pool of ours has ${seatsNeeded} free licenses for ${d.domain} (each new domain goes into an empty pool of its own, and a client's own workspace never takes a new client). Run an audit to find empty pools, add a new pool, or recycle a cancelled client's pool.`,
      );
    }
    adminAssignments.set(d.domain.toLowerCase(), pick.id);
    remainingByAdmin.set(pick.id, room(pick) - seatsNeeded);
    claimedBy.set(pick.id, d.domain);
  }

  // An empty pool taken by this client leaves the project of whoever used it before;
  // otherwise "Cancel project" on that old project would cancel this client.
  const freshPools = [...new Set(adminAssignments.values())].filter((id) => {
    const c = candidateById.get(id);
    return !!c && !c.sameClient && !(c.projectName && clientProjects.has(c.projectName));
  });
  const project = await resolveOrderProject(tx, input.projectName);

  // Compute order totals & dates
  const totalSeats = input.domains.reduce((sum, d) => sum + d.users.length, 0);
  const startDate = input.startDate ?? new Date();
  const endDate = addPeriod(startDate, input.billingCycle ?? "yearly");

  const orderNumber = await nextOrderNumber(tx);

  {
    const o = await tx.order.create({
      data: {
        orderNumber,
        clientId: clientId!,
        subscriptionType: input.subscriptionType ?? DEFAULT_PLAN,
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
        projectId: project?.id ?? null,
        externalId: input.externalId ?? null,
        dnsAccountId: input.dnsAccountId ?? null,
        paymentMethod: input.paymentMethod ?? "manual",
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
          // null: the publish finds the account that holds the zone (and records it)
          dnsAccountId: d.dnsAccountId ?? input.dnsAccountId ?? null,
          // Carry verification forward when same client reuses a domain
          verificationStatus: reused?.verificationStatus ?? "unverified",
          verifiedAt: reused?.verifiedAt ?? null,
          googleDomainId: reused?.googleDomainId ?? null,
        },
      });
      for (let ui = 0; ui < d.users.length; ui++) {
        const u = d.users[ui]!;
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
            // The first user of a NEW domain is the designated workspace super-admin
            // (granted on Google during provisioning so the client self-manages).
            // An add-on to a domain the client already runs must not add another.
            isWorkspaceAdmin: ui === 0 && !pinnedDomains.has(domainLower),
            status: "pending",
          },
        });
      }
    }

    if (freshPools.length > 0) {
      await tx.adminAccount.updateMany({
        where: {
          id: { in: freshPools },
          OR: [{ projectId: { not: null } }, { projectName: { not: null } }],
        },
        data: { projectId: null, projectName: null },
      });
    }

    return o;
  }
}

function addPeriod(d: Date, cycle: BillingCycle): Date {
  const out = new Date(d);
  if (cycle === "yearly") out.setFullYear(out.getFullYear() + 1);
  else out.setMonth(out.getMonth() + 1);
  return out;
}

// What order answers say about an order's project and DNS accounts (never a credential).
const PROJECT_REF = { select: { id: true, code: true, name: true } } as const;
const DNS_ACCOUNT_REF = { select: { id: true, label: true, provider: true } } as const;

/** Replace a row's raw dnsAccount relation by its ref (label and provider name). */
function withDnsRef<T extends { dnsAccount: { id: string; label: string; provider: string } | null }>(
  row: T,
): Omit<T, "dnsAccount"> & { dnsAccount: DnsAccountRefData | null } {
  return { ...row, dnsAccount: row.dnsAccount ? dnsAccountRef(row.dnsAccount) : null };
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
        { externalId: { contains: q.search.trim(), mode: "insensitive" } },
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
        project: PROJECT_REF,
        dnsAccount: DNS_ACCOUNT_REF,
        domains: {
          select: {
            id: true,
            domain: true,
            seatsRequested: true,
            status: true,
            verificationStatus: true,
            adminAccount: { select: { id: true, displayName: true, domain: true } },
            dnsAccountId: true,
            dnsAccount: DNS_ACCOUNT_REF,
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

  return {
    items: items.map((o) => ({ ...withDnsRef(o), domains: o.domains.map(withDnsRef) })),
    total,
    limit,
    offset,
  };
}

export async function getOrder(id: string) {
  const order = await prisma.order.findUnique({
    where: { id },
    include: {
      client: true,
      dealClosedBy: { select: { id: true, fullName: true, email: true, role: true } },
      project: PROJECT_REF,
      dnsAccount: DNS_ACCOUNT_REF,
      domains: {
        include: {
          adminAccount: { select: { id: true, displayName: true, domain: true, impersonationEmail: true } },
          dnsAccount: DNS_ACCOUNT_REF,
          users: { orderBy: { emailPrefix: "asc" } },
          // its DNS records for Google mail (domainRecords.service.ts), shown as ticks
          records: { select: { kind: true, state: true, name: true, value: true, priority: true, note: true, addedAt: true } },
        },
        orderBy: { domain: "asc" },
      },
    },
  });
  if (!order) throw new NotFoundError("Order");
  // A cancelled domain whose recycled pool's cancel did not finish (the pool is not
  // offered to new clients yet): its page offers Finish cancel (cancelUnfinished).
  const removedOn = [
    ...new Set(order.domains.filter((d) => d.status === "cancelled" && d.removedAt && d.adminAccountId).map((d) => d.adminAccountId!)),
  ];
  const unfinished = new Set<string>();
  for (const poolId of removedOn) {
    const pool = await prisma.adminAccount.findUnique({ where: { id: poolId } });
    if (pool && (await poolCancelUnfinished(pool))) unfinished.add(poolId);
  }
  // A live domain of this open order on a recycled pool our operator still runs: the pool
  // was not handed to the client's admin yet (a placement still waiting, or an import,
  // which never hands a pool over on its own). Retry on the order does that (its page
  // offers it then).
  let handOverWaiting = false;
  if (!["cancelled", "deleted"].includes(order.status)) {
    const livePools = [
      ...new Set(
        order.domains
          .filter((d) => d.adminAccountId && d.removedAt === null && d.status !== "cancelled" && d.status !== "cancelling")
          .map((d) => d.adminAccountId!),
      ),
    ];
    for (const poolId of livePools) {
      const pool = await prisma.adminAccount.findUnique({ where: { id: poolId } });
      if (pool && pool.status === "active" && operatorOnSubdomain(pool) && !pool.isPlaceholder) {
        handOverWaiting = true;
        break;
      }
    }
  }
  return {
    ...withDnsRef(order),
    handOverWaiting,
    domains: order.domains.map((d) => ({
      ...withDnsRef(d),
      cancelUnfinished: d.status === "cancelled" && !!d.removedAt && !!d.adminAccountId && unfinished.has(d.adminAccountId),
      records: sortRecords(d.records),
    })),
  };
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
      project: PROJECT_REF,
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
