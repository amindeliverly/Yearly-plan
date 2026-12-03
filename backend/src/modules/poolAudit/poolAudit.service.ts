import type { Prisma } from "@prisma/client";
import { prisma } from "../../lib/database.js";
import { callGoogleApi } from "../../lib/googleApiClient.js";
import { ConflictError, NotFoundError } from "../../lib/errors.js";
import { logger } from "../../lib/logger.js";
import { poolAuditQueue } from "../../lib/queues.js";
import { recordPoolEvent, recordPoolEventOnce } from "../admins/poolEvent.service.js";
import { READY_FOR_NEW_CLIENT_SQL } from "../admins/poolSql.js";
import {
  ACCESS_PROBLEMS,
  classifyAccessError,
  isDeletedOperatorEntry,
  isRecycledPool,
  isRunAsEmail,
  operatorOnSubdomain,
  POOL_CHANGED_HANDS,
  recycledSubdomain,
  storedAsOurs,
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
  /**
   * users other than ours, as stored (see storedAsOurs): the client's users. On a client
   * pool the client's admin the system runs through is one of them (rule 9), except on a
   * legacy pool, whose stored count leaves it out as before (rule 8).
   */
  userCount: number | null;
  /** the client's super-admins, as stored (ours left out; a client pool's stored admin included, not a legacy pool's) */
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
 *
 * What was read through an account the pool no longer runs through is never saved: a
 * hand-over or a hand-back switches the pool's account and then deletes the old one, so
 * an audit that read through it would otherwise write "admin missing" (and journal a
 * lost access) on a working pool, or a user list from before the switch. The pool is
 * then read again, once, through its new account.
 */
export async function auditPool(adminAccountId: string): Promise<PoolAuditResult> {
  for (let attempt = 0; ; attempt++) {
    const result = await auditThroughRunAs(adminAccountId);
    if (result !== "moved") return result;
    if (attempt >= 1) throw new ConflictError(POOL_CHANGED_HANDS);
    logger.info({ adminAccountId }, "pool audit: the pool changed hands while it was read; reading it again");
  }
}

async function auditThroughRunAs(adminAccountId: string): Promise<PoolAuditResult | "moved"> {
  const admin = await prisma.adminAccount.findUnique({ where: { id: adminAccountId } });
  if (!admin) throw new NotFoundError("Admin account");
  const imp = admin.impersonationEmail;
  // Writes below happen only while the pool still runs through the account that read it.
  const stillRunAs = { id: adminAccountId, impersonationEmail: imp };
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
        // our operator a hand-over deleted a moment ago: Google's list can still show it
        if (isDeletedOperatorEntry(admin, u.id)) continue;
        const email = u.primaryEmail.toLowerCase();
        rows.push({
          adminAccountId,
          email,
          fullName: u.name?.fullName ?? null,
          googleUserId: u.id ?? null,
          isAdmin: u.isAdmin === true,
          isDelegatedAdmin: u.isDelegatedAdmin === true,
          // ours, not a client's: on a recycled pool our operator only, with its Google
          // id (any other account, on the sub-domain or at our deleted operator's old
          // address too, is the client's); on a client pool only a legacy idle-pool
          // placeholder admin (the client's admin the system runs through is a client
          // user, rule 9), except on a legacy pool, whose stored list keeps marking the
          // account it runs through as before rule 9 (storedAsOurs; rule 8)
          isOperator: storedAsOurs(admin, email, u.id),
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
    const saved = await prisma.adminAccount.updateMany({
      where: stillRunAs,
      data: { accessStatus: status, accessCheckedAt: now, accessError: message },
    });
    if (saved.count === 0) return "moved";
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

  const saved = await prisma.$transaction(
    async (tx) => {
      const r = await tx.adminAccount.updateMany({
        where: stillRunAs,
        data: {
          accessStatus: "ok",
          accessCheckedAt: now,
          accessError: null,
          workspaceUserCount: userCount,
          workspaceAdminCount: adminCount,
          workspaceDomains: domains as unknown as Prisma.InputJsonValue,
        },
      });
      if (r.count === 0) return false;
      await tx.poolWorkspaceUser.deleteMany({ where: { adminAccountId } });
      await tx.poolWorkspaceUser.createMany({ data: rows, skipDuplicates: true });
      return true;
    },
    { maxWait: 10_000, timeout: 60_000 },
  );
  if (!saved) return "moved";
  await noteAccessChange(adminAccountId, admin.accessStatus, "ok", null);
  const result: PoolAuditResult = { adminAccountId, accessStatus: "ok", accessError: null, userCount, adminCount, domains };
  await confirmAddedPoolEmpty(admin, result, rows).catch((e) =>
    logger.warn({ err: e, adminAccountId }, "could not check whether a pool added as ours is empty"),
  );
  return result;
}

/**
 * A pool added as ours (addedAs "ours", createAdmin) that was never offered yet: once an
 * audit shows Google holds nothing but our admin and its sub-domain, it is marked
 * available (idleSince; our admin's Google id is recorded too), so new clients can be
 * placed in it. Otherwise it stays unavailable, and the journal says once what else is
 * there (pool_not_empty). Pools of ours from before, recycled pools and pools that ever
 * held a client are never touched. Returns what it found.
 */
export async function confirmAddedPoolEmpty(
  admin: NonNullable<Awaited<ReturnType<typeof prisma.adminAccount.findUnique>>>,
  result: PoolAuditResult,
  rows: Array<{ email: string; googleUserId?: string | null; isOperator?: boolean }>,
): Promise<"available" | "not_empty" | "not_applicable"> {
  const sub = recycledSubdomain(admin);
  if (admin.addedAs !== "ours" || !sub || !operatorOnSubdomain(admin) || !admin.isPlaceholder || admin.idleSince) {
    return "not_applicable";
  }
  if (result.accessStatus !== "ok") return "not_applicable";
  if ((await prisma.orderDomain.count({ where: { adminAccountId: admin.id } })) > 0) return "not_applicable";
  const operator = admin.impersonationEmail.trim().toLowerCase();
  const others = rows.filter((r) => !r.isOperator).map((r) => r.email);
  const otherDomains = result.domains.map((d) => d.domain).filter((d) => d !== sub);
  if (others.length === 0 && otherDomains.length === 0) {
    const ourId = rows.find((r) => r.isOperator && r.email.trim().toLowerCase() === operator)?.googleUserId ?? null;
    const marked = await prisma.adminAccount.updateMany({
      where: { id: admin.id, impersonationEmail: admin.impersonationEmail, isPlaceholder: true, idleSince: null },
      data: { idleSince: new Date(), ...(ourId ? { operatorGoogleId: ourId, operatorRemovalPending: false } : {}) },
    });
    if (marked.count === 0) return "not_applicable";
    await recordPoolEvent({
      adminAccountId: admin.id,
      eventType: "pool_available",
      adminEmail: operator,
      detail: `Added as one of our pools: Google shows only our admin ${operator} and ${sub} in it, so it is offered to new clients.`,
    });
    return "available";
  }
  const parts = [
    ...(others.length > 0 ? [`${others.length} other account(s) (${others.slice(0, 5).join(", ")}${others.length > 5 ? ", …" : ""})`] : []),
    ...(otherDomains.length > 0 ? [`other domain(s) (${otherDomains.slice(0, 5).join(", ")})`] : []),
  ];
  await recordPoolEventOnce({
    adminAccountId: admin.id,
    eventType: "pool_not_empty",
    adminEmail: operator,
    detail: `Added as one of our pools, but Google shows more than our admin ${operator} and ${sub} in it: ${parts.join(" and ")}. It is not offered to new clients until they are removed in Google and an audit runs again.`.slice(0, 1000),
  });
  return "not_empty";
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

  // ready for a new client, as the pools list's "empty" filter counts it (poolSql.ts)
  const [{ count: empty }] = await prisma.$queryRaw<[{ count: number }]>`
    SELECT COUNT(*)::int AS count FROM admin_accounts a WHERE COALESCE(${READY_FOR_NEW_CLIENT_SQL}, false)
  `;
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

/**
 * The stored audit for one pool: status, domains, admins and users, as saved (isOperator
 * as the audit marked it; isRunAs marks the account the system works through). One
 * reading follows today's rules: in a client pool (no system sub-domain) the account the
 * system works through is the client's admin, a client user (rule 9), so it is never
 * shown as ours, even in a list an audit saved before that rule. The counts are the
 * stored ones (the last audit's or license sync's; the page reads a client pool's
 * older count, which left its admin out, as such). Nothing stored changes.
 */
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
      // whether the pool is recycled, and the account it works through (isRunAsEmail)
      consoleEmail: true,
      isPlaceholder: true,
      placeholderEmail: true,
      placeholderDomain: true,
    },
  });
  if (!admin) throw new NotFoundError("Admin account");
  const stored = await prisma.poolWorkspaceUser.findMany({
    where: { adminAccountId },
    orderBy: [{ isOperator: "desc" }, { isAdmin: "desc" }, { email: "asc" }],
  });
  const clientPool = !isRecycledPool(admin);
  const users = stored
    .map((u) => {
      const isRunAs = isRunAsEmail(admin, u.email);
      return { ...u, isOperator: clientPool && isRunAs ? false : u.isOperator, isRunAs };
    })
    .sort((a, b) => Number(b.isOperator) - Number(a.isOperator) || Number(b.isAdmin) - Number(a.isAdmin) || a.email.localeCompare(b.email));
  const {
    consoleEmail: _c,
    isPlaceholder: _p,
    placeholderEmail: _pe,
    placeholderDomain: _pd,
    ...facts
  } = admin;
  return {
    ...facts,
    workspaceDomains: (admin.workspaceDomains as unknown as WorkspaceDomain[] | null) ?? [],
    users,
  };
}
