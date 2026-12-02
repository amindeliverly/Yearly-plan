import { prisma } from "../../lib/database.js";
import { NotFoundError } from "../../lib/errors.js";
import { getAdminUsage } from "../admins/admin.service.js";
import { getProjectMetaByName } from "./project.repo.js";
import type { Prisma } from "@prisma/client";

// Admins with no project_name (NULL / empty / whitespace) collapse into one bucket.
export const UNASSIGNED = "(Unassigned)";

export interface ListProjectsQuery {
  search?: string;
}

/**
 * A "project" is the free-text AdminAccount.projectName — many admin pools share
 * one name. List = distinct project_name with license aggregates (GROUP BY).
 * Never selects the password column.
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
    SELECT
      COALESCE(NULLIF(TRIM(a.project_name), ''), ${UNASSIGNED}) AS project_name,
      COUNT(*)::bigint AS admin_count,
      COALESCE(SUM(a.total_licenses), 0)::bigint AS total_licenses,
      COALESCE(SUM(s.used_licenses), 0)::bigint AS used,
      COALESCE(SUM(COALESCE(s.free_licenses, a.total_licenses)), 0)::bigint AS free
    FROM admin_accounts a
    LEFT JOIN current_license_status s ON s.admin_account_id = a.id
    WHERE (${search}::text IS NULL OR a.project_name ILIKE '%' || ${search} || '%')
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

  const pools = await prisma.adminAccount.findMany({ where, select: { id: true } });
  if (pools.length === 0) {
    throw new NotFoundError(`Project "${name}"`);
  }

  const usage = await getAdminUsage(pools.map((p) => p.id));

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
  };
}
