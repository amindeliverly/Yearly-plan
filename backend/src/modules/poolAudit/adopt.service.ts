import type { Prisma } from "@prisma/client";
import { prisma } from "../../lib/database.js";
import { logger } from "../../lib/logger.js";
import { nextOrderNumber, POOL_PLACEMENT_LOCK } from "../orders/order.service.js";
import { writeAudit } from "../audit/audit.service.js";
import { recordPoolEvent } from "../admins/poolEvent.service.js";
import { operatorOnSubdomain, recycledSubdomain } from "../admins/poolOperator.js";

// ─────────────────────────────────────────────────────────────────────────────
// Adopt existing clients. The imported pools hold clients the app has no record
// of, so they can't be cancelled or recycled. This turns the stored audit into
// client + order records without touching Google: one client and one order per
// project (a project is one client's batch of pools), or per pool when the pool
// has no project. Our own admin is never recorded as a client user; in a client's own
// workspace the stored admin the system runs through is the client's admin, one of its
// paid users, so it is recorded with them (rule 9; the audit marks who is ours).
// Billing for these clients was handled outside the system, so the orders are
// created already paid.
// ─────────────────────────────────────────────────────────────────────────────

interface Actor {
  actorId?: string;
  actorEmail?: string;
  ip?: string;
}

export interface PlannedDomain {
  adminAccountId: string;
  poolName: string;
  domain: string;
  users: Array<{
    email: string;
    fullName: string | null;
    googleUserId: string | null;
    isAdmin: boolean;
    suspended: boolean;
    googleCreatedAt: Date | null;
  }>;
}

interface PlannedGroup {
  key: string;
  projectName: string | null;
  clientName: string;
  clientEmail: string;
  existingClientId: string | null;
  startDate: Date;
  domains: PlannedDomain[];
}

export interface AdoptReport {
  dryRun: boolean;
  clients: number;
  orders: number;
  pools: number;
  domains: number;
  users: number;
  plan: Array<{ client: string; email: string; pools: number; domains: number; users: number }>;
  skipped: Array<{ pool: string; reason: string }>;
  notReady: { notAudited: number; noAccess: number; empty: number };
}

const EARLIEST_PLAUSIBLE = new Date("2020-01-01T00:00:00Z");

/** Another order landed on a group's pools or domains after the plan was made. */
class OrdersChangedError extends Error {
  constructor() {
    super("a pool or domain of this group got an order meanwhile; run the import again");
  }
}

/** Given and family name from a Google full name (the prefix when there is none). */
export function splitName(fullName: string | null, fallback: string) {
  const parts = (fullName ?? "").trim().split(/\s+/).filter(Boolean);
  return {
    givenName: parts[0] ?? fallback,
    familyName: parts.slice(1).join(" ") || "User",
  };
}

type Db = Pick<Prisma.TransactionClient, "$queryRaw">;

/**
 * The client a project already belongs to: the one client holding live orders on
 * the project's pools, or null when there is none (or, wrongly, more than one).
 * A project is one client's batch of pools ("Cancel project" refuses to run over
 * two clients), so users found in another of its pools join that client. This
 * matters when pools are imported one at a time, right after they are added.
 */
async function projectClient(
  db: Db,
  projectName: string,
): Promise<{ id: string; email: string; fullName: string } | null> {
  const rows = await db.$queryRaw<Array<{ id: string; email: string; full_name: string }>>`
    SELECT DISTINCT c.id, c.email, c.full_name
    FROM order_domains d
    JOIN orders o ON o.id = d.order_id
    JOIN clients c ON c.id = o.client_id
    JOIN admin_accounts a ON a.id = d.admin_account_id
    WHERE lower(trim(a.project_name)) = lower(trim(${projectName}))
      AND d.status::text <> 'cancelled'
      AND d.removed_at IS NULL
  `;
  const only = rows.length === 1 ? rows[0]! : null;
  return only ? { id: only.id, email: only.email, fullName: only.full_name } : null;
}

/**
 * Plan (dryRun) or create orders for audited pools that have users but no
 * order records. Only pools with working API access and a stored audit qualify.
 */
export async function adoptPools(input: {
  adminIds?: string[];
  dryRun?: boolean;
  actor?: Actor;
}): Promise<AdoptReport> {
  return (await adoptPoolsWithDetail(input)).report;
}

/**
 * adoptPools, plus the domains and users behind the report: the planned ones on a
 * dry run, the ones really recorded otherwise. Used by "Save live data".
 *   ordersChanged — a pool in scope has orders, its orders changed after its audit,
 *                   or it got an order before its group was written (for a pool that
 *                   had no orders a moment ago and was just audited: try again)
 *   failures      — why groups that should have been written were not
 */
export async function adoptPoolsWithDetail(input: {
  adminIds?: string[];
  dryRun?: boolean;
  actor?: Actor;
}): Promise<{ report: AdoptReport; domains: PlannedDomain[]; ordersChanged: boolean; failures: string[] }> {
  const dryRun = input.dryRun !== false;
  const scope = input.adminIds?.length ? { id: { in: input.adminIds } } : {};

  const [notAudited, noAccess, empty] = await Promise.all([
    prisma.adminAccount.count({ where: { ...scope, status: "active", accessStatus: null } }),
    prisma.adminAccount.count({
      where: { ...scope, status: "active", accessStatus: { not: null }, NOT: { accessStatus: "ok" } },
    }),
    prisma.adminAccount.count({ where: { ...scope, status: "active", accessStatus: "ok", workspaceUserCount: 0 } }),
  ]);

  const pools = await prisma.adminAccount.findMany({
    where: { ...scope, status: "active", accessStatus: "ok", workspaceUserCount: { gt: 0 } },
    select: {
      id: true,
      displayName: true,
      domain: true,
      projectId: true,
      projectName: true,
      adminCreatedAt: true,
      // who "our" accounts are (recycledSubdomain)
      impersonationEmail: true,
      consoleEmail: true,
      isPlaceholder: true,
      placeholderEmail: true,
      placeholderDomain: true,
    },
    orderBy: { displayName: "asc" },
  });
  const skipped: AdoptReport["skipped"] = [];

  // A pool that already has live order records is already in the loop.
  const busyRows = await prisma.orderDomain.findMany({
    where: { adminAccountId: { in: pools.map((p) => p.id) }, status: { not: "cancelled" }, removedAt: null },
    select: { adminAccountId: true },
    distinct: ["adminAccountId"],
  });
  const busy = new Set(busyRows.map((r) => r.adminAccountId));
  let ordersChanged = busy.size > 0;
  const failures: string[] = [];

  // Domains and emails already live elsewhere can't be recorded twice.
  const liveDomains = new Set(
    (
      await prisma.orderDomain.findMany({
        where: { status: { not: "cancelled" }, removedAt: null },
        select: { domain: true },
      })
    ).map((d) => d.domain.toLowerCase()),
  );
  const liveEmails = new Set(
    (
      await prisma.orderUser.findMany({ where: { status: { not: "deleted" } }, select: { email: true } })
    ).map((u) => u.email.toLowerCase()),
  );

  const candidates = pools.filter((p) => {
    if (busy.has(p.id)) {
      skipped.push({ pool: p.displayName, reason: "already has orders" });
      return false;
    }
    return true;
  });

  const allRows = await prisma.poolWorkspaceUser.findMany({
    where: { adminAccountId: { in: candidates.map((p) => p.id) } },
    orderBy: [{ isAdmin: "desc" }, { email: "asc" }],
  });
  const usersByPool = new Map<string, typeof allRows>();
  const auditedAt = new Map<string, number>();
  for (const u of allRows) {
    auditedAt.set(u.adminAccountId, Math.max(auditedAt.get(u.adminAccountId) ?? 0, u.auditedAt.getTime()));
    if (u.isOperator) continue;
    const list = usersByPool.get(u.adminAccountId) ?? [];
    list.push(u);
    usersByPool.set(u.adminAccountId, list);
  }

  // The user list comes from the last audit, so it must be newer than the pool's
  // last order change (a cancel since then would bring back deleted users).
  const lastOrderChange = new Map<string, number>();
  for (const d of await prisma.orderDomain.findMany({
    where: { adminAccountId: { in: candidates.map((p) => p.id) } },
    select: { adminAccountId: true, createdAt: true, removedAt: true },
  })) {
    const t = Math.max(d.createdAt.getTime(), d.removedAt?.getTime() ?? 0);
    lastOrderChange.set(d.adminAccountId!, Math.max(lastOrderChange.get(d.adminAccountId!) ?? 0, t));
  }

  // Group pools the way Projects and "Cancel project" do: by project name, or one
  // client per pool when the pool has no project.
  const groups = new Map<string, PlannedGroup>();
  for (const p of candidates) {
    if (!auditedAt.has(p.id)) {
      skipped.push({ pool: p.displayName, reason: "not audited yet (its user count came from a license sync): run an audit" });
      continue;
    }
    if ((lastOrderChange.get(p.id) ?? 0) > auditedAt.get(p.id)!) {
      skipped.push({ pool: p.displayName, reason: "its last audit is older than its last order change: run the audit again" });
      ordersChanged = true;
      continue;
    }
    const poolUsers = (usersByPool.get(p.id) ?? []).filter((u) => {
      if (liveEmails.has(u.email.toLowerCase())) {
        skipped.push({ pool: p.displayName, reason: `${u.email} is already an active order user` });
        return false;
      }
      return true;
    });
    if (poolUsers.length === 0) {
      skipped.push({ pool: p.displayName, reason: "no users left to record" });
      continue;
    }

    const byDomain = new Map<string, PlannedDomain>();
    const sub = recycledSubdomain(p);
    for (const u of poolUsers) {
      const domain = u.email.split("@")[1]!.toLowerCase();
      if (sub && domain === sub) {
        skipped.push({ pool: p.displayName, reason: `${u.email} is on our system sub-domain` });
        continue;
      }
      if (liveDomains.has(domain)) {
        skipped.push({ pool: p.displayName, reason: `${domain} already belongs to an order` });
        continue;
      }
      const d = byDomain.get(domain) ?? { adminAccountId: p.id, poolName: p.displayName, domain, users: [] };
      d.users.push({
        email: u.email.toLowerCase(),
        fullName: u.fullName,
        googleUserId: u.googleUserId,
        isAdmin: u.isAdmin,
        suspended: u.suspended,
        googleCreatedAt: u.googleCreatedAt,
      });
      byDomain.set(domain, d);
    }
    if (byDomain.size === 0) continue;

    const projectName = p.projectName?.trim() || null;
    const key = projectName ? `project:${projectName.toLowerCase()}` : `pool:${p.id}`;
    const group =
      groups.get(key) ??
      ({
        key,
        projectName,
        clientName: projectName ?? p.displayName,
        clientEmail: "",
        existingClientId: null,
        startDate: new Date(),
        domains: [],
      } as PlannedGroup);
    group.domains.push(...byDomain.values());
    if (p.adminCreatedAt && p.adminCreatedAt >= EARLIEST_PLAUSIBLE && p.adminCreatedAt < group.startDate) {
      group.startDate = p.adminCreatedAt;
    }
    groups.set(key, group);
  }

  // Client: the project's client when its other pools already have one; else the
  // group's first super-admin, else its first user (an existing client by email).
  for (const g of groups.values()) {
    const owner = g.projectName ? await projectClient(prisma, g.projectName) : null;
    if (owner) {
      g.existingClientId = owner.id;
      g.clientEmail = owner.email;
      g.clientName = owner.fullName;
      continue;
    }
    const all = g.domains.flatMap((d) => d.users);
    g.clientEmail = (all.find((u) => u.isAdmin) ?? all[0])!.email;
    const existing = await prisma.client.findUnique({ where: { email: g.clientEmail }, select: { id: true } });
    g.existingClientId = existing?.id ?? null;
  }

  const list = [...groups.values()];
  const report: AdoptReport = {
    dryRun,
    clients: list.filter((g) => !g.existingClientId).length,
    orders: list.length,
    pools: new Set(list.flatMap((g) => g.domains.map((d) => d.adminAccountId))).size,
    domains: list.reduce((n, g) => n + g.domains.length, 0),
    users: list.reduce((n, g) => n + g.domains.reduce((m, d) => m + d.users.length, 0), 0),
    plan: list.map(planRow),
    skipped,
    notReady: { notAudited, noAccess, empty },
  };
  if (dryRun) return { report, domains: list.flatMap((g) => g.domains), ordersChanged, failures };

  // Write each group; the report then counts what was really created.
  const today = new Date().toISOString().slice(0, 10);
  const done: PlannedGroup[] = [];
  let clientsCreated = 0;
  for (const g of list) {
    try {
      const { clientCreated } = await createAdoptedOrder(g, today);
      done.push(g);
      if (clientCreated) clientsCreated += 1;
    } catch (e) {
      logger.warn({ err: e, group: g.clientName }, "adopt: group failed");
      report.skipped.push({ pool: g.clientName, reason: `not imported: ${(e as Error).message}` });
      if (e instanceof OrdersChangedError) ordersChanged = true;
      else failures.push((e as Error).message);
    }
  }
  report.clients = clientsCreated;
  report.orders = done.length;
  report.pools = new Set(done.flatMap((g) => g.domains.map((d) => d.adminAccountId))).size;
  report.domains = done.reduce((n, g) => n + g.domains.length, 0);
  report.users = done.reduce((n, g) => n + g.domains.reduce((m, d) => m + d.users.length, 0), 0);
  report.plan = done.map(planRow);

  // A staff member (dashboard, Save live data), or the worker right after a pool was added.
  const onePool = input.adminIds?.length === 1 ? input.adminIds[0] : undefined;
  await writeAudit({
    eventType: "admin_pools.clients_adopted",
    actorType: input.actor?.actorId ? "staff" : "system",
    actorId: input.actor?.actorId,
    actorEmail: input.actor?.actorEmail,
    ip: input.actor?.ip,
    adminAccountId: onePool,
    payload: { ...report, plan: undefined, skipped: report.skipped.length },
  });
  return { report, domains: done.flatMap((g) => g.domains), ordersChanged, failures };
}

function planRow(g: PlannedGroup): AdoptReport["plan"][number] {
  return {
    client: g.clientName,
    email: g.clientEmail,
    pools: new Set(g.domains.map((d) => d.adminAccountId)).size,
    domains: g.domains.length,
    users: g.domains.reduce((m, d) => m + d.users.length, 0),
  };
}

async function createAdoptedOrder(g: PlannedGroup, today: string): Promise<{ clientCreated: boolean }> {
  const totalSeats = g.domains.reduce((n, d) => n + d.users.length, 0);
  const endDate = new Date(g.startDate);
  endDate.setFullYear(endDate.getFullYear() + 1);
  const poolIds = [...new Set(g.domains.map((d) => d.adminAccountId))];
  let orderNumber = "";
  let clientCreated = false;

  await prisma.$transaction(async (tx) => {
    // Same lock as createOrder; then check again that nothing landed meanwhile.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(${POOL_PLACEMENT_LOCK})`;
    const busy = await tx.orderDomain.count({
      where: {
        OR: [
          { adminAccountId: { in: poolIds } },
          { domain: { in: g.domains.map((d) => d.domain) } },
        ],
        status: { not: "cancelled" },
        removedAt: null,
      },
    });
    if (busy > 0) throw new OrdersChangedError();
    orderNumber = await nextOrderNumber(tx);

    // Read the client again under the lock: a pool of the same project (or a pool
    // with the same first admin) may have been imported a moment ago.
    const owner = g.projectName ? await projectClient(tx, g.projectName) : null;
    if (owner) {
      g.existingClientId = owner.id;
      g.clientEmail = owner.email;
      g.clientName = owner.fullName;
    }
    let clientId =
      g.existingClientId ??
      (await tx.client.findUnique({ where: { email: g.clientEmail }, select: { id: true } }))?.id ??
      null;
    if (!clientId) {
      clientId = (
        await tx.client.create({
          data: {
            fullName: g.clientName,
            email: g.clientEmail,
            companyName: g.clientName,
            status: "active",
            notes: `Imported from the Google Workspace audit on ${today}.`,
          },
        })
      ).id;
      clientCreated = true;
    }

    const order = await tx.order.create({
      data: {
        orderNumber,
        clientId,
        subscriptionType: "Google Workspace (imported)",
        billingCycle: "yearly",
        totalSeats,
        currency: "USD",
        startDate: g.startDate,
        endDate,
        renewalDate: endDate,
        status: "active",
        paymentMethod: "manual",
        // Billed outside the system: paid, so it never shows up in Pending bills.
        manuallyPaid: true,
        manuallyPaidAt: new Date(),
        manualBillingInfo: "Billing was handled outside the system (imported from Google).",
        notes: `Imported on ${today} from the users found in Google. Billing was handled outside the system, so the order is marked paid. Price and billing dates were not imported; check them.`,
      },
    });

    for (const d of g.domains) {
      const od = await tx.orderDomain.create({
        data: {
          orderId: order.id,
          domain: d.domain,
          adminAccountId: d.adminAccountId,
          seatsRequested: d.users.length,
          status: "active",
          verificationStatus: "verified",
          verifiedAt: new Date(),
        },
      });
      await tx.orderUser.createMany({
        data: d.users.map((u) => {
          const prefix = u.email.split("@")[0]!;
          const { givenName, familyName } = splitName(u.fullName, prefix);
          return {
            orderId: order.id,
            orderDomainId: od.id,
            adminAccountId: d.adminAccountId,
            emailPrefix: prefix,
            email: u.email,
            fullName: u.fullName ?? prefix,
            givenName,
            familyName,
            googleUserId: u.googleUserId,
            isWorkspaceAdmin: u.isAdmin,
            status: "active" as const,
            provisionedAt: u.googleCreatedAt ?? new Date(),
            errorMessage: u.suspended ? "Suspended in Google at import time." : null,
          };
        }),
      });
    }

    // A client holds these pools now: a recycled pool our operator runs is no longer
    // idle, as when a placement reclaims it (records only, nothing in Google). A legacy
    // "Reset to available" pool is not one (operatorOnSubdomain is false there) and keeps
    // its markers: its placeholder admin is removed in Google only by the next placement,
    // and without the markers our legacy operator would read as the client's admin.
    //
    // Nor is such a pool handed to the imported client's admin on its own: the sweep hands
    // a pool over by itself only once a placement or a cancel of this system recorded our
    // operator's Google id (sweepRecycledPools), so the import clears it. Staff hand the
    // pool over with Retry on the imported order; that placement records the id again.
    const run = (
      await tx.adminAccount.findMany({
        where: { id: { in: poolIds } },
        select: {
          id: true,
          impersonationEmail: true,
          consoleEmail: true,
          isPlaceholder: true,
          idleSince: true,
          placeholderEmail: true,
          placeholderDomain: true,
        },
      })
    ).filter((p) => operatorOnSubdomain(p));
    const reclaimed = run.filter((p) => p.isPlaceholder || p.idleSince !== null).map((p) => p.id);
    if (reclaimed.length > 0) {
      await tx.adminAccount.updateMany({
        where: { id: { in: reclaimed } },
        data: { isPlaceholder: false, idleSince: null },
      });
    }
    if (run.length > 0) {
      await tx.adminAccount.updateMany({
        where: { id: { in: run.map((p) => p.id) }, operatorRemovalPending: false },
        data: { operatorGoogleId: null },
      });
    }
  }, { maxWait: 10_000, timeout: 60_000 });

  for (const poolId of poolIds) {
    await recordPoolEvent({
      adminAccountId: poolId,
      eventType: "client_adopted",
      clientLabel: g.clientName,
      detail: `Existing users recorded under order ${orderNumber}.`,
    }).catch((e) => logger.warn({ err: e, poolId }, "adopt: pool event not recorded"));
  }
  return { clientCreated };
}
