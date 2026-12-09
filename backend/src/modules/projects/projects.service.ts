import { prisma } from "../../lib/database.js";
import { NotFoundError } from "../../lib/errors.js";
import { getAdminUsage } from "../admins/admin.service.js";
import { getProjectMetaByName } from "./project.repo.js";
import { Prisma } from "@prisma/client";

// Admins with no project_name (NULL / empty / whitespace) collapse into one bucket.
export const UNASSIGNED = "(Unassigned)";

export interface ListProjectsQuery {
  search?: string;
}

/**
 * A project's pools: the pools tagged with its name (AdminAccount.projectName, as the
 * pool CSV import sets it) and the pools that hold, or held, a domain of an order placed
 * in it (Order.projectId, chosen on New Order; those pools are not tagged).
 */
const PROJECT_POOLS = Prisma.sql`
  SELECT COALESCE(NULLIF(TRIM(a.project_name), ''), ${UNASSIGNED}) AS project_name, a.id AS admin_id
  FROM admin_accounts a
  UNION
  SELECT p.name, d.admin_account_id
  FROM orders o
  JOIN projects p ON p.id = o.project_id
  LEFT JOIN order_domains d ON d.order_id = o.id`;

/**
 * Projects with their pools' license aggregates (GROUP BY). A project is a name shared by
 * many pools (AdminAccount.projectName), or one chosen for orders on New Order: such a
 * project is listed too, also before any of its orders has a pool. Never selects the
 * password column.
 */
export async function listProjects(q: ListProjectsQuery = {}) {
  const search = q.search?.trim() || null;

  const rows = await prisma.$queryRaw<
    Array<{
      project_name: string;
      admin_count: bigint;
      total_licenses: bigint;
      used: bigint;
      free: bigint;
    }>
  >`
    WITH members AS (${PROJECT_POOLS})
    SELECT
      m.project_name,
      COUNT(a.id)::bigint AS admin_count,
      COALESCE(SUM(a.total_licenses), 0)::bigint AS total_licenses,
      COALESCE(SUM(s.used_licenses), 0)::bigint AS used,
      COALESCE(SUM(COALESCE(s.free_licenses, a.total_licenses)), 0)::bigint AS free
    FROM members m
    LEFT JOIN admin_accounts a ON a.id = m.admin_id
    LEFT JOIN current_license_status s ON s.admin_account_id = a.id
    WHERE (${search}::text IS NULL OR (m.project_name <> ${UNASSIGNED} AND m.project_name ILIKE '%' || ${search} || '%'))
    GROUP BY 1
    ORDER BY admin_count DESC, project_name ASC
  `;

  const metas = await prisma.project.findMany({ select: { id: true, code: true, name: true } });
  const metaByName = new Map(metas.map((m) => [m.name, m]));

  const items = rows.map((r) => {
    const meta = metaByName.get(r.project_name);
    return {
      projectName: r.project_name,
      projectId: meta?.id ?? null,
      code: meta?.code ?? null,
      adminCount: Number(r.admin_count),
      totalLicenses: Number(r.total_licenses),
      used: Number(r.used),
      free: Number(r.free),
    };
  });

  return { items, total: items.length, limit: items.length, offset: 0 };
}

/**
 * Detail for one project: every admin pool in it plus their linked domains /
 * clients / orders (via getAdminUsage, which never selects the password).
 */
export async function getProjectByName(name: string) {
  const where: Prisma.AdminAccountWhereInput =
    name === UNASSIGNED
      ? { OR: [{ projectName: null }, { projectName: "" }] }
      : { projectName: name };

  const project = name === UNASSIGNED ? null : await prisma.project.findUnique({ where: { name }, select: { id: true } });
  const [tagged, orderPools, orders] = await Promise.all([
    prisma.adminAccount.findMany({ where, select: { id: true } }),
    project
      ? prisma.orderDomain.findMany({
          where: { order: { projectId: project.id }, adminAccountId: { not: null } },
          select: { adminAccountId: true },
          distinct: ["adminAccountId"],
        })
      : Promise.resolve([]),
    // the orders placed in this project on New Order (Cancel project cancels these)
    project
      ? prisma.order.findMany({
          where: { projectId: project.id },
          orderBy: { createdAt: "desc" },
          select: {
            id: true,
            orderNumber: true,
            externalId: true,
            status: true,
            createdAt: true,
            client: { select: { id: true, fullName: true, email: true } },
          },
        })
      : Promise.resolve([]),
  ]);
  const poolIds = [...new Set([...tagged.map((p) => p.id), ...orderPools.flatMap((d) => (d.adminAccountId ? [d.adminAccountId] : []))])];
  if (poolIds.length === 0 && orders.length === 0) {
    throw new NotFoundError(`Project "${name}"`);
  }

  // A pool that is here only because it holds (or held) an order of this project lists only
  // that project's domains: its other domains (an earlier client's, say) are not this project's.
  const taggedIds = new Set(tagged.map((p) => p.id));
  const orderIds = new Set(orders.map((o) => o.id));
  const usage = (await getAdminUsage(poolIds)).map((u) =>
    taggedIds.has(u.admin.id) ? u : { ...u, domains: u.domains.filter((d) => orderIds.has(d.order.id)) },
  );

  const totals = {
    totalLicenses: usage.reduce((s, u) => s + u.admin.totalLicenses, 0),
    totalDomainsEver: usage.reduce((s, u) => s + u.stats.totalDomainsEver, 0),
    activeDomains: usage.reduce((s, u) => s + u.stats.activeDomains, 0),
    totalUsersEver: usage.reduce((s, u) => s + u.stats.totalUsersEver, 0),
    activeUsers: usage.reduce((s, u) => s + u.stats.activeUsers, 0),
    uniqueClients: new Set(usage.flatMap((u) => u.domains.map((d) => d.order.client.id))).size,
    uniqueOrders: new Set(usage.flatMap((u) => u.domains.map((d) => d.order.id))).size,
  };

  const meta = name === UNASSIGNED ? null : await getProjectMetaByName(name);

  return {
    projectName: name,
    projectId: meta?.id ?? null,
    code: meta?.code ?? null,
    notes: meta?.notes ?? null,
    adminCount: usage.length,
    totals,
    pools: usage,
    orders,
  };
}
