import type { Prisma } from "@prisma/client";
import { prisma } from "../../lib/database.js";
import { callGoogleApi } from "../../lib/googleApiClient.js";
import { NotFoundError } from "../../lib/errors.js";
import { poolAuditQueue } from "../../lib/queues.js";
import { recordPoolEvent } from "../admins/poolEvent.service.js";
import {
  ACCESS_PROBLEMS,
  classifyAccessError,
  isOurAccount,
  type AccessStatus,
} from "../admins/poolOperator.js";

// ─────────────────────────────────────────────────────────────────────────────
// Pool access audit. Many imported pools are stale: the client left, or their
// admin was deleted or renamed, without our records changing. An audit checks,
// per pool, whether the system can still act through the stored admin, and
// stores the workspace's domains, admins and users. It only reads from Google.
// ─────────────────────────────────────────────────────────────────────────────

export interface WorkspaceDomain {
  domain: string;
  isPrimary: boolean;
  verified: boolean;
}

export interface PoolAuditResult {
  adminAccountId: string;
  accessStatus: AccessStatus;
  accessError: string | null;
  /** users other than our operator admin */
  userCount: number | null;
  /** super-admins other than our operator admin */
  adminCount: number | null;
  domains: WorkspaceDomain[];
}

const NEVER = "1970-01-01T00:00:00.000Z";

function toDate(v: string | null | undefined): Date | null {
  if (!v || v === NEVER) return null;
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? null : d;
}

/**
 * Audit one pool. On success the stored user list is replaced. On failure the
 * previous list is kept (it shows who was there last time) and only the access
 * status changes.
 */
export async function auditPool(adminAccountId: string): Promise<PoolAuditResult> {
  const admin = await prisma.adminAccount.findUnique({ where: { id: adminAccountId } });
  if (!admin) throw new NotFoundError("Admin account");
  const imp = admin.impersonationEmail;
  const customer = admin.customerId ?? "my_customer";
  const now = new Date();

  // Only a failure talking to Google says something about access. Database errors
  // (e.g. a busy connection pool) are thrown as-is so the job retries without
  // marking the pool "Check failed".
  const rows: Prisma.PoolWorkspaceUserCreateManyInput[] = [];
  let domains: WorkspaceDomain[];
  try {
    let pageToken: string | undefined;
    let pages = 0;
    do {
      const res = await callGoogleApi(imp, async ({ directory }) =>
        directory.users.list({ customer, maxResults: 500, pageToken, projection: "basic" }),
      );
      for (const u of res.data.users ?? []) {
        if (!u.primaryEmail) continue;
        const email = u.primaryEmail.toLowerCase();
        rows.push({
          adminAccountId,
          email,
          fullName: u.name?.fullName ?? null,
          googleUserId: u.id ?? null,
          isAdmin: u.isAdmin === true,
          isDelegatedAdmin: u.isDelegatedAdmin === true,
          // ours, not a client's: the operator, or a legacy idle-pool placeholder admin
          isOperator: isOurAccount(admin, email),
          suspended: u.suspended === true,
          orgUnitPath: u.orgUnitPath ?? null,
          googleCreatedAt: toDate(u.creationTime),
          lastLoginAt: toDate(u.lastLoginTime),
          auditedAt: now,
        });
      }
      pageToken = res.data.nextPageToken ?? undefined;
      pages += 1;
    } while (pageToken && pages < 40);

    const domRes = await callGoogleApi(imp, async ({ directory }) => directory.domains.list({ customer }));
    domains = (domRes.data.domains ?? [])
      .filter((d) => !!d.domainName)
      .map((d) => ({
        domain: d.domainName!.toLowerCase(),
        isPrimary: d.isPrimary === true,
        verified: d.verified === true,
      }));
  } catch (e) {
    const { status, message } = classifyAccessError(e);
    await prisma.adminAccount.update({
      where: { id: adminAccountId },
      data: { accessStatus: status, accessCheckedAt: now, accessError: message },
    });
    await noteAccessChange(adminAccountId, admin.accessStatus, status, message);
    return {
      adminAccountId,
      accessStatus: status,
      accessError: message,
      userCount: admin.workspaceUserCount,
      adminCount: admin.workspaceAdminCount,
      domains: (admin.workspaceDomains as unknown as WorkspaceDomain[] | null) ?? [],
    };
  }

  const userCount = rows.filter((r) => !r.isOperator).length;
  const adminCount = rows.filter((r) => !r.isOperator && r.isAdmin).length;

  await prisma.$transaction([
    prisma.poolWorkspaceUser.deleteMany({ where: { adminAccountId } }),
    prisma.poolWorkspaceUser.createMany({ data: rows, skipDuplicates: true }),
    prisma.adminAccount.update({
      where: { id: adminAccountId },
      data: {
        accessStatus: "ok",
        accessCheckedAt: now,
        accessError: null,
        workspaceUserCount: userCount,
        workspaceAdminCount: adminCount,
        workspaceDomains: domains as unknown as Prisma.InputJsonValue,
      },
    }),
  ]);
  await noteAccessChange(adminAccountId, admin.accessStatus, "ok", null);
  return { adminAccountId, accessStatus: "ok", accessError: null, userCount, adminCount, domains };
}

/** Journal access being lost or regained (not every routine re-check). */
async function noteAccessChange(
  adminAccountId: string,
  before: string | null,
  after: AccessStatus,
  message: string | null,
): Promise<void> {
  if (before === after) return;
  const lost = (ACCESS_PROBLEMS as string[]).includes(after);
  const regained = after === "ok" && !!before && before !== "ok";
  if (!lost && !regained) return;
  await recordPoolEvent({
    adminAccountId,
    eventType: lost ? "access_lost" : "access_restored",
    detail: lost ? `${after}: ${message ?? ""}`.slice(0, 300) : `API access works again (was ${before}).`,
  });
}

export type AuditScope = "all" | "problems" | "unchecked";

/** Data of a pool-audit job. importAfter: record the users found as the pool's client order. */
export interface PoolAuditJobData {
  adminAccountId: string;
  importAfter?: boolean;
}

/**
 * Queue audits. Pools already waiting in the queue are not queued twice.
 * Decommissioned pools are never audited.
 */
export async function enqueuePoolAudits(input: {
  adminIds?: string[];
  scope?: AuditScope;
  importAfter?: boolean;
}): Promise<{ queued: number; alreadyQueued: number }> {
  const where: Prisma.AdminAccountWhereInput = { status: { not: "decommissioned" } };
  if (input.adminIds?.length) {
    where.id = { in: input.adminIds };
  } else if (input.scope === "problems") {
    where.accessStatus = { in: [...ACCESS_PROBLEMS, "error"] };
  } else if (input.scope === "unchecked") {
    where.accessStatus = null;
  }
  const pools = await prisma.adminAccount.findMany({ where, select: { id: true } });

  // A queued plain audit does not import, so an import job only skips pools that
  // already have an import job waiting.
  const importAfter = input.importAfter === true;
  const pending = await poolAuditQueue.getJobs(["waiting", "active", "delayed", "prioritized"]);
  const inQueue = new Set(
    pending
      .map((j) => j?.data as PoolAuditJobData | undefined)
      .filter((d) => !importAfter || d?.importAfter === true)
      .map((d) => d?.adminAccountId),
  );
  const toQueue = pools.filter((p) => !inQueue.has(p.id));

  const stamp = Date.now();
  if (toQueue.length > 0) {
    await poolAuditQueue.addBulk(
      toQueue.map((p) => {
        const data: PoolAuditJobData = importAfter ? { adminAccountId: p.id, importAfter } : { adminAccountId: p.id };
        return {
          name: importAfter ? "audit-import" : "audit-one",
          data,
          // An import job retries a passing failure (network, quota) a few more times.
          opts: {
            jobId: `${importAfter ? "audit-import" : "audit"}-${p.id}-${stamp}`,
            attempts: importAfter ? 4 : 2,
            backoff: { type: "exponential" as const, delay: importAfter ? 30_000 : 5000 },
          },
        };
      }),
    );
  }
  return { queued: toQueue.length, alreadyQueued: pools.length - toQueue.length };
}

/**
 * Right after pools are added: audit them and record the users already in each
 * workspace as that pool's client order (see the audit worker). Purchased seats
 * minus those users is what stays free.
 */
export async function enqueueAuditAndImport(adminIds: string[]): Promise<{ queued: number; alreadyQueued: number }> {
  if (adminIds.length === 0) return { queued: 0, alreadyQueued: 0 };
  return enqueuePoolAudits({ adminIds, importAfter: true });
}

/** Counts per access status (non-decommissioned pools) plus queue progress. */
export async function getAuditSummary() {
  const groups = await prisma.adminAccount.groupBy({
    by: ["accessStatus"],
    where: { status: { not: "decommissioned" } },
    _count: { _all: true },
  });
  const byStatus: Record<string, number> = {};
  for (const g of groups) byStatus[g.accessStatus ?? "unchecked"] = g._count._all;

  const empty = await prisma.adminAccount.count({
    where: { status: "active", accessStatus: "ok", workspaceUserCount: 0 },
  });
  const last = await prisma.adminAccount.aggregate({ _max: { accessCheckedAt: true } });
  const counts = await poolAuditQueue.getJobCounts("waiting", "active", "delayed", "prioritized");

  return {
    byStatus,
    emptyPools: empty,
    lastCheckedAt: last._max.accessCheckedAt,
    queue: {
      waiting: (counts.waiting ?? 0) + (counts.delayed ?? 0) + (counts.prioritized ?? 0),
      active: counts.active ?? 0,
    },
  };
}

/** The stored audit for one pool: status, domains, admins and users. */
export async function getPoolWorkspace(adminAccountId: string) {
  const admin = await prisma.adminAccount.findUnique({
    where: { id: adminAccountId },
    select: {
      id: true,
      displayName: true,
      impersonationEmail: true,
      accessStatus: true,
      accessCheckedAt: true,
      accessError: true,
      workspaceUserCount: true,
      workspaceAdminCount: true,
      workspaceDomains: true,
    },
  });
  if (!admin) throw new NotFoundError("Admin account");
  const users = await prisma.poolWorkspaceUser.findMany({
    where: { adminAccountId },
    orderBy: [{ isOperator: "desc" }, { isAdmin: "desc" }, { email: "asc" }],
  });
  return {
    ...admin,
    workspaceDomains: (admin.workspaceDomains as unknown as WorkspaceDomain[] | null) ?? [],
    users,
  };
}
