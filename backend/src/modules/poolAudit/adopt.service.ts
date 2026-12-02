import { prisma } from "../../lib/database.js";
import { logger } from "../../lib/logger.js";
import { nextOrderNumber, POOL_PLACEMENT_LOCK } from "../orders/order.service.js";
import { writeAudit } from "../audit/audit.service.js";
import { recordPoolEvent } from "../admins/poolEvent.service.js";

// ─────────────────────────────────────────────────────────────────────────────
// Adopt existing clients. The imported pools hold clients the app has no record
// of, so they can't be cancelled or recycled. This turns the stored audit into
// client + order records without touching Google: one client and one order per
// project (a project is one client's batch of pools), or per pool when the pool
// has no project. Our operator admin is never recorded as a client user.
// ─────────────────────────────────────────────────────────────────────────────

interface Actor {
  actorId?: string;
  actorEmail?: string;
}

interface PlannedDomain {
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

function splitName(fullName: string | null, fallback: string) {
  const parts = (fullName ?? "").trim().split(/\s+/).filter(Boolean);
  return {
    givenName: parts[0] ?? fallback,
    familyName: parts.slice(1).join(" ") || "User",
  };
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
    for (const u of poolUsers) {
      const domain = u.email.split("@")[1]!.toLowerCase();
      if (p.placeholderDomain && domain === p.placeholderDomain.toLowerCase()) {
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

  // Client email: the group's first super-admin, else its first user.
  for (const g of groups.values()) {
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
    plan: list.map((g) => ({
      client: g.clientName,
      email: g.clientEmail,
      pools: new Set(g.domains.map((d) => d.adminAccountId)).size,
      domains: g.domains.length,
      users: g.domains.reduce((m, d) => m + d.users.length, 0),
    })),
    skipped,
    notReady: { notAudited, noAccess, empty },
  };
  if (dryRun) return report;

  // Write each group; the report then counts what was really created.
  const today = new Date().toISOString().slice(0, 10);
  const done: PlannedGroup[] = [];
  for (const g of list) {
    try {
      await createAdoptedOrder(g, today);
      done.push(g);
    } catch (e) {
      logger.warn({ err: e, group: g.clientName }, "adopt: group failed");
      report.skipped.push({ pool: g.clientName, reason: `not imported: ${(e as Error).message}` });
    }
  }
  report.clients = done.filter((g) => !g.existingClientId).length;
  report.orders = done.length;
  report.pools = new Set(done.flatMap((g) => g.domains.map((d) => d.adminAccountId))).size;
  report.domains = done.reduce((n, g) => n + g.domains.length, 0);
  report.users = done.reduce((n, g) => n + g.domains.reduce((m, d) => m + d.users.length, 0), 0);
  report.plan = report.plan.filter((row) => done.some((g) => g.clientName === row.client && g.clientEmail === row.email));

  await writeAudit({
    eventType: "admin_pools.clients_adopted",
    actorType: "staff",
    actorId: input.actor?.actorId,
    actorEmail: input.actor?.actorEmail,
    payload: { ...report, plan: undefined, skipped: report.skipped.length },
  });
  return report;
}

async function createAdoptedOrder(g: PlannedGroup, today: string): Promise<void> {
  const totalSeats = g.domains.reduce((n, d) => n + d.users.length, 0);
  const endDate = new Date(g.startDate);
  endDate.setFullYear(endDate.getFullYear() + 1);
  const poolIds = [...new Set(g.domains.map((d) => d.adminAccountId))];
  let orderNumber = "";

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
    if (busy > 0) throw new Error("a pool or domain of this group got an order meanwhile; run the import again");
    orderNumber = await nextOrderNumber(tx);

    const clientId =
      g.existingClientId ??
      (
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
        notes: `Imported on ${today} from the users found in Google. Price and billing dates were not imported; check them.`,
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
  }, { maxWait: 10_000, timeout: 60_000 });

  for (const poolId of poolIds) {
    await recordPoolEvent({
      adminAccountId: poolId,
      eventType: "client_adopted",
      clientLabel: g.clientName,
      detail: `Existing users recorded under order ${orderNumber}.`,
    }).catch((e) => logger.warn({ err: e, poolId }, "adopt: pool event not recorded"));
  }
}
