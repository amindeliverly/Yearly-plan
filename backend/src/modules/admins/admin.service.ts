import { prisma } from "../../lib/database.js";
import { ConflictError, NotFoundError } from "../../lib/errors.js";
import { callGoogleApi } from "../../lib/googleApiClient.js";
import { upsertProjectByName } from "../projects/project.repo.js";
import { liveOrderDomainsForSeats } from "../licenses/license.service.js";
import { listPoolCandidates } from "./poolEligibility.js";
import { ACCESS_PROBLEMS, countSeats, isDeletedOperatorEntry, isOurAccount, runsAsClientAdmin } from "./poolOperator.js";
import { READY_FOR_NEW_CLIENT_SQL } from "./poolSql.js";
import type { WorkspaceDomain } from "../poolAudit/poolAudit.service.js";
import { Prisma, type AdminAccountStatus } from "@prisma/client";

export interface CreateAdminInput {
  displayName: string;
  primaryEmail: string;
  /** Optional — derived from primaryEmail when omitted. Still stored (used for deprovision-by-domain). */
  domain?: string;
  impersonationEmail: string;
  projectName?: string;
  projectSheet?: string;
  password?: string;
  provider?: string;
  adminCreatedAt?: Date | string | null;
  customerId?: string;
  totalLicenses?: number;
  skuId?: string;
  productId?: string;
  notes?: string;
  /** Recovery email Google may ask for when the operator admin signs in (optional). */
  recoveryEmail?: string;
}

/** Derive the workspace domain from an email address (the part after '@'), lowercased. */
export function deriveDomain(email: string): string {
  return (email.split("@")[1] ?? "").trim().toLowerCase();
}

/** Parse a CSV/user-supplied date into a Date, or undefined when blank/invalid. */
function parseAdminDate(value?: Date | string | null): Date | undefined {
  if (value == null || value === "") return undefined;
  const d = value instanceof Date ? value : new Date(value);
  return Number.isNaN(d.getTime()) ? undefined : d;
}

export async function createAdmin(input: CreateAdminInput) {
  const domain = (
    input.domain && input.domain.trim() ? input.domain : deriveDomain(input.primaryEmail)
  ).toLowerCase();
  if (!domain) {
    throw new ConflictError("Could not determine domain from primaryEmail (missing '@'?)");
  }

  const existing = await prisma.adminAccount.findFirst({
    where: {
      OR: [
        { primaryEmail: input.primaryEmail.toLowerCase() },
        { domain },
      ],
    },
  });
  if (existing) {
    throw new ConflictError("Admin with this email or domain already exists");
  }

  const project = input.projectName?.trim()
    ? await upsertProjectByName(input.projectName)
    : null;

  return prisma.adminAccount.create({
    data: {
      displayName: input.displayName,
      primaryEmail: input.primaryEmail.toLowerCase(),
      domain,
      impersonationEmail: input.impersonationEmail.toLowerCase(),
      projectName: input.projectName || null,
      projectId: project?.id ?? null,
      projectSheet: input.projectSheet || null,
      password: input.password || null,
      provider: input.provider || null,
      recoveryEmail: input.recoveryEmail?.trim() ? input.recoveryEmail.trim().toLowerCase() : null,
      adminCreatedAt: parseAdminDate(input.adminCreatedAt),
      customerId: input.customerId,
      totalLicenses: input.totalLicenses ?? 20,
      skuId: input.skuId,
      productId: input.productId,
      notes: input.notes,
    },
  });
}

export interface UpdateAdminInput {
  displayName?: string;
  status?: AdminAccountStatus;
  totalLicenses?: number;
  notes?: string;
  customerId?: string;
  impersonationEmail?: string;
  skuId?: string;
  productId?: string;
  projectName?: string;
  projectSheet?: string;
  password?: string;
  provider?: string;
  adminCreatedAt?: Date | string | null;
  consoleEmail?: string;
  consolePassword?: string;
  recoveryEmail?: string;
}

export async function updateAdmin(id: string, input: UpdateAdminInput) {
  const current = await prisma.adminAccount.findUnique({
    where: { id },
    select: { impersonationEmail: true, projectName: true },
  });
  if (!current) throw new NotFoundError("Admin account");

  const data: Prisma.AdminAccountUpdateInput = {};
  if (input.displayName !== undefined) data.displayName = input.displayName;
  if (input.status !== undefined) data.status = input.status;
  if (input.totalLicenses !== undefined) data.totalLicenses = input.totalLicenses;
  if (input.notes !== undefined) data.notes = input.notes;
  if (input.customerId !== undefined) data.customerId = input.customerId;
  if (input.impersonationEmail !== undefined) {
    const imp = input.impersonationEmail.toLowerCase();
    data.impersonationEmail = imp;
    // A new admin means the old access result no longer applies: let the next
    // sweep or audit check the pool again.
    if (imp !== current.impersonationEmail.toLowerCase()) {
      data.accessStatus = null;
      data.accessError = null;
      data.accessCheckedAt = null;
    }
  }
  if (input.skuId !== undefined) data.skuId = input.skuId || null;
  if (input.productId !== undefined) data.productId = input.productId || null;
  if (input.projectName !== undefined) {
    // Keep the project link in step with the name (Projects, Cancel project and
    // the client import all group by it).
    const name = input.projectName?.trim() || null;
    if (name !== (current.projectName?.trim() || null)) {
      data.projectName = name;
      data.project = name
        ? { connect: { id: (await upsertProjectByName(name))!.id } }
        : { disconnect: true };
    }
  }
  if (input.projectSheet !== undefined) data.projectSheet = input.projectSheet || null;
  if (input.provider !== undefined) data.provider = input.provider || null;
  if (input.adminCreatedAt !== undefined) {
    data.adminCreatedAt = parseAdminDate(input.adminCreatedAt) ?? null;
  }
  // Password: only overwrite when a non-empty value is supplied (blank = keep existing).
  if (input.password !== undefined && input.password !== "") {
    data.password = input.password;
  }
  // Browser-automation credentials (all optional; console* fall back to
  // impersonationEmail / password when null). consolePassword is a write-only
  // secret — only overwrite on a non-empty value.
  if (input.consoleEmail !== undefined) {
    data.consoleEmail = input.consoleEmail ? input.consoleEmail.toLowerCase() : null;
  }
  if (input.recoveryEmail !== undefined) {
    data.recoveryEmail = input.recoveryEmail ? input.recoveryEmail.toLowerCase() : null;
  }
  if (input.consolePassword !== undefined && input.consolePassword !== "") {
    data.consolePassword = input.consolePassword;
  }

  try {
    return await prisma.adminAccount.update({ where: { id }, data });
  } catch {
    throw new NotFoundError("Admin account");
  }
}

export async function getAdmin(id: string) {
  const admin = await prisma.adminAccount.findUnique({ where: { id } });
  if (!admin) throw new NotFoundError("Admin account");
  return admin;
}

export interface WorkspaceUser {
  primaryEmail: string;
  fullName: string | null;
  suspended: boolean;
  isAdmin: boolean;
  /**
   * one of our accounts, not a client user: on a recycled pool our operator only (any
   * other account, the client's admin the system runs through included, is the
   * client's), on a legacy pool the operator admin or a legacy placeholder admin
   */
  isOurAdmin: boolean;
  lastLoginTime: string | null;
  creationTime: string | null;
}

export interface WorkspaceUsersResult {
  ok: true;
  /** every user in Google, our admin included */
  total: number;
  /**
   * seats used, counted like the license sync: every account but a seat for sale (a
   * legacy placeholder admin; our operator on an idle recycled pool of 2 or more seats)
   */
  used: number;
  totalLicenses: number;
  free: number;
  customerId: string;
  users: WorkspaceUser[];
}

/**
 * Fetch the REAL Google Workspace users of an admin pool (via Directory
 * users.list, paginated), so staff can see exactly which users exist and how
 * many of the purchased licenses are actually used. Never returns the password.
 */
export async function listWorkspaceUsers(adminId: string): Promise<WorkspaceUsersResult> {
  const admin = await prisma.adminAccount.findUnique({
    where: { id: adminId },
    select: {
      id: true,
      impersonationEmail: true,
      consoleEmail: true,
      isPlaceholder: true,
      placeholderEmail: true,
      placeholderDomain: true,
      customerId: true,
      totalLicenses: true,
      operatorGoogleId: true,
      operatorRemovalPending: true,
    },
  });
  if (!admin) throw new NotFoundError("Admin account");

  const customer = admin.customerId ?? "my_customer";
  const users: WorkspaceUser[] = [];
  const ids: Array<string | null> = [];
  let pageToken: string | undefined;
  let pages = 0;

  do {
    const res = await callGoogleApi(admin.impersonationEmail, async ({ directory }) =>
      directory.users.list({ customer, maxResults: 500, orderBy: "email", pageToken }),
    );
    for (const gu of res.data.users ?? []) {
      // our operator a hand-over deleted a moment ago: Google's list can still show it
      if (isDeletedOperatorEntry(admin, gu.id)) continue;
      users.push({
        primaryEmail: gu.primaryEmail ?? "",
        fullName: gu.name?.fullName ?? null,
        suspended: gu.suspended === true,
        isAdmin: gu.isAdmin === true,
        isOurAdmin: isOurAccount(admin, gu.primaryEmail, gu.id),
        lastLoginTime: gu.lastLoginTime ?? null,
        creationTime: gu.creationTime ?? null,
      });
      ids.push(gu.id ?? null);
    }
    pageToken = res.data.nextPageToken ?? undefined;
    pages++;
  } while (pageToken && pages < 30); // safety cap (~15k users) vs proxy timeout

  // Same rule as syncAdminLicense, so this tab and the Admin pools list agree.
  const { used } = countSeats(
    admin,
    users.map((u, i) => ({ email: u.primaryEmail, id: ids[i] })),
    await liveOrderDomainsForSeats(admin),
  );
  return {
    ok: true,
    total: users.length,
    used,
    totalLicenses: admin.totalLicenses,
    free: Math.max(0, admin.totalLicenses - used),
    customerId: customer,
    users,
  };
}

/**
 * Pool filter by the last access check (sync or audit):
 *   ok | problem (no access) | unchecked | empty (ready for a new client: reachable, no
 *   users besides our admin, and a recycled pool marked available with 2 or more seats)
 *   | in_use (reachable and not empty: the "In use" part of the Pool access bar)
 *   or one exact status (admin_missing, dwd_missing, not_admin, suspended, error)
 */
export type AccessFilter =
  | "ok"
  | "problem"
  | "unchecked"
  | "empty"
  | "in_use"
  | "admin_missing"
  | "dwd_missing"
  | "not_admin"
  | "suspended"
  | "error";

export interface ListAdminsQuery {
  status?: AdminAccountStatus;
  search?: string;
  access?: AccessFilter;
  limit?: number;
  offset?: number;
  orderBy?: "free_licenses_asc" | "free_licenses_desc" | "name";
}

function accessCondition(access: AccessFilter): Prisma.Sql {
  switch (access) {
    case "ok":
      return Prisma.sql`a.access_status = 'ok'`;
    case "problem":
      return Prisma.sql`a.access_status IN (${Prisma.join([...ACCESS_PROBLEMS, "error"])})`;
    case "unchecked":
      return Prisma.sql`a.access_status IS NULL`;
    case "empty":
      // ready for a new client (poolSql.ts), counted like the audit summary's emptyPools
      return Prisma.sql`COALESCE(${READY_FOR_NEW_CLIENT_SQL}, false)`;
    case "in_use":
      // reachable and not empty, counted like the audit summary (ok minus empty,
      // decommissioned pools left out); a pool whose users were never counted stays in
      return Prisma.sql`a.status::text <> 'decommissioned' AND a.access_status = 'ok'
        AND NOT COALESCE(${READY_FOR_NEW_CLIENT_SQL}, false)`;
    default:
      return Prisma.sql`a.access_status = ${access}`;
  }
}

export async function listAdmins(q: ListAdminsQuery = {}) {
  const limit = Math.min(q.limit ?? 50, 2000);
  const offset = q.offset ?? 0;

  const conds: Prisma.Sql[] = [];
  if (q.status) conds.push(Prisma.sql`a.status::text = ${q.status}`);
  if (q.search) {
    const s = `%${q.search}%`;
    conds.push(
      Prisma.sql`(a.display_name ILIKE ${s} OR a.domain ILIKE ${s} OR a.primary_email ILIKE ${s} OR a.project_name ILIKE ${s})`,
    );
  }
  if (q.access) conds.push(accessCondition(q.access));
  const where = conds.length ? Prisma.sql`WHERE ${Prisma.join(conds, " AND ")}` : Prisma.empty;

  const rows = await prisma.$queryRaw<Array<{
    id: string;
    display_name: string;
    primary_email: string;
    domain: string;
    impersonation_email: string;
    status: AdminAccountStatus;
    total_licenses: number;
    used_licenses: number | null;
    free_licenses: number | null;
    license_synced_at: Date | null;
    customer_id: string | null;
    project_name: string | null;
    project_sheet: string | null;
    provider: string | null;
    admin_created_at: Date | null;
    access_status: string | null;
    access_checked_at: Date | null;
    access_error: string | null;
    workspace_user_count: number | null;
    workspace_admin_count: number | null;
    client_users: number | null;
    ready_for_new_client: boolean;
  }>>`
    SELECT
      a.id,
      a.display_name,
      a.primary_email,
      a.domain,
      a.impersonation_email,
      a.status,
      a.total_licenses,
      s.used_licenses,
      s.free_licenses,
      a.license_synced_at,
      a.customer_id,
      a.project_name,
      a.project_sheet,
      a.provider,
      a.admin_created_at,
      a.access_status,
      a.access_checked_at,
      a.access_error,
      a.workspace_user_count,
      a.workspace_admin_count,
      -- users in Google besides our admin (same number as workspace_user_count)
      a.workspace_user_count AS client_users,
      -- the "Empty, ready for a new client" rule of the access filter (poolSql.ts)
      COALESCE(${READY_FOR_NEW_CLIENT_SQL}, false) AS ready_for_new_client
    FROM admin_accounts a
    LEFT JOIN current_license_status s ON s.admin_account_id = a.id
    ${where}
    ORDER BY
      CASE WHEN ${q.orderBy ?? "free_licenses_desc"} = 'free_licenses_asc' THEN COALESCE(s.free_licenses, a.total_licenses) END ASC,
      CASE WHEN ${q.orderBy ?? "free_licenses_desc"} = 'free_licenses_desc' THEN COALESCE(s.free_licenses, a.total_licenses) END DESC,
      CASE WHEN ${q.orderBy ?? "free_licenses_desc"} = 'name' THEN a.display_name END ASC
    LIMIT ${limit}
    OFFSET ${offset}
  `;

  const [{ count: total }] = await prisma.$queryRaw<[{ count: number }]>`
    SELECT COUNT(*)::int AS count FROM admin_accounts a ${where}
  `;

  return { items: rows, total, limit, offset };
}

export interface HardDeleteResult {
  ok: boolean;
  reason?: string;
  totalDomains?: number;
  totalUsers?: number;
}

/**
 * Hard-delete an admin pool. Allowed only when no ACTIVE clients/users are
 * connected to it. Cancelled/deleted users do NOT block deletion — those
 * are historical-only references that get nullified instead.
 *
 * Note: this does NOT touch Google. The Workspace admin account itself stays.
 */
export async function hardDeleteAdmin(id: string): Promise<HardDeleteResult> {
  const admin = await prisma.adminAccount.findUnique({
    where: { id },
    select: { id: true, displayName: true },
  });
  if (!admin) throw new NotFoundError("Admin account");

  const [activeDomains, activeUsers, totalDomains, totalUsers] = await Promise.all([
    prisma.orderDomain.count({
      where: {
        adminAccountId: id,
        status: { in: ["pending_provision", "provisioning", "active"] },
        removedAt: null,
      },
    }),
    prisma.orderUser.count({
      where: {
        adminAccountId: id,
        status: { in: ["pending", "active"] },
      },
    }),
    prisma.orderDomain.count({ where: { adminAccountId: id } }),
    prisma.orderUser.count({ where: { adminAccountId: id } }),
  ]);

  if (activeDomains > 0 || activeUsers > 0) {
    return {
      ok: false,
      reason: `Cannot hard-delete: ${activeDomains} active domain(s) and ${activeUsers} active user(s) still connected to this pool. Cancel them first, then delete.`,
      totalDomains: activeDomains,
      totalUsers: activeUsers,
    };
  }

  // Safe to delete. Null out historical references first so audit data
  // (cancelled domains/users) is preserved without an FK violation.
  await prisma.$transaction([
    prisma.orderUser.updateMany({
      where: { adminAccountId: id },
      data: { adminAccountId: null },
    }),
    prisma.orderDomain.updateMany({
      where: { adminAccountId: id },
      data: { adminAccountId: null },
    }),
    prisma.licenseSnapshot.deleteMany({ where: { adminAccountId: id } }),
    prisma.adminAccount.delete({ where: { id } }),
  ]);

  return { ok: true, totalDomains, totalUsers };
}

export interface DecommissionResult {
  ok: boolean;
  activeOrderDomains: number;
  message: string;
}

/**
 * Mark an admin pool as decommissioned. Existing user accounts and domains
 * stay in Google — we only stop sending NEW orders to this pool. If the
 * pool still has active order domains, returns a warning but proceeds when
 * `force: true` is passed.
 */
export async function decommissionAdmin(
  id: string,
  force = false,
): Promise<DecommissionResult> {
  const admin = await prisma.adminAccount.findUnique({
    where: { id },
    select: { id: true, displayName: true, status: true },
  });
  if (!admin) throw new NotFoundError("Admin account");
  if (admin.status === "decommissioned") {
    return {
      ok: false,
      activeOrderDomains: 0,
      message: "Already decommissioned",
    };
  }

  const activeDomains = await prisma.orderDomain.count({
    where: {
      adminAccountId: id,
      status: { in: ["active", "provisioning", "pending_provision"] },
    },
  });

  if (activeDomains > 0 && !force) {
    return {
      ok: false,
      activeOrderDomains: activeDomains,
      message: `${activeDomains} active order domain(s) still use this pool. Pass force=true to proceed anyway (existing domains/users keep working in Google).`,
    };
  }

  await prisma.adminAccount.update({
    where: { id },
    data: { status: "decommissioned" },
  });

  return {
    ok: true,
    activeOrderDomains: activeDomains,
    message: `Admin "${admin.displayName}" decommissioned. No new orders will be routed here.`,
  };
}

/** What Google says about a pool, next to our order records (see getAdminUsage). */
export interface PoolGoogleState {
  totalLicenses: number;
  /** seats used per the last license sync (the Admin pools list shows the same) */
  usedLicenses: number | null;
  freeLicenses: number | null;
  syncedAt: Date | null;
  /** users in Google besides our admin */
  clientUsers: number | null;
  /** 1 when our operator admin takes one of the used seats, 0 when it doesn't */
  ourAdminSeat: 0 | 1 | null;
  /**
   * True while a client holds a recycled pool: our own admin is removed and the system
   * works through the client's super-admin (runsAs) until the client is cancelled.
   */
  runsAsClientAdmin: boolean;
  /** the account the system acts through in this workspace (impersonationEmail) */
  runsAs: string;
  accessStatus: string | null;
  accessCheckedAt: Date | null;
  primaryDomain: string | null;
  workspaceDomains: WorkspaceDomain[];
}

/** The stored [{ domain, isPrimary, verified }] from the last audit, primary first. */
function readWorkspaceDomains(value: Prisma.JsonValue | null): WorkspaceDomain[] {
  if (!Array.isArray(value)) return [];
  const out: WorkspaceDomain[] = [];
  for (const v of value) {
    const d = v as { domain?: unknown; isPrimary?: unknown; verified?: unknown } | null;
    if (d && typeof d.domain === "string") {
      out.push({ domain: d.domain, isPrimary: d.isPrimary === true, verified: d.verified === true });
    }
  }
  return out.sort((a, b) => Number(b.isPrimary) - Number(a.isPrimary) || a.domain.localeCompare(b.domain));
}

/**
 * Full usage history for one (or many) admin pools — every domain + every user
 * ever provisioned against this pool, with current status, dates, and the
 * client/order each belongs to — plus what Google says (`google`).
 */
export async function getAdminUsage(adminIds: string[]) {
  if (adminIds.length === 0) return [];

  const [domains, users, admins, licenses] = await Promise.all([
    prisma.orderDomain.findMany({
      where: { adminAccountId: { in: adminIds } },
      include: {
        order: {
          select: {
            id: true,
            orderNumber: true,
            status: true,
            client: {
              select: { id: true, fullName: true, email: true, companyName: true },
            },
          },
        },
        users: {
          select: { id: true, status: true },
        },
      },
      orderBy: { createdAt: "desc" },
    }),
    prisma.orderUser.findMany({
      where: { adminAccountId: { in: adminIds } },
      include: {
        order: {
          select: {
            id: true,
            orderNumber: true,
            status: true,
            client: {
              select: { id: true, fullName: true, email: true, companyName: true },
            },
          },
        },
        orderDomain: { select: { id: true, domain: true } },
      },
      orderBy: { createdAt: "desc" },
    }),
    prisma.adminAccount.findMany({
      where: { id: { in: adminIds } },
      select: {
        id: true,
        displayName: true,
        domain: true,
        primaryEmail: true,
        impersonationEmail: true,
        totalLicenses: true,
        status: true,
        skuId: true,
        productId: true,
        projectName: true,
        projectSheet: true,
        provider: true,
        adminCreatedAt: true,
        accessStatus: true,
        accessCheckedAt: true,
        workspaceUserCount: true,
        workspaceDomains: true,
        // who "our" accounts are (google.runsAsClientAdmin); not returned in `admin`
        consoleEmail: true,
        isPlaceholder: true,
        placeholderEmail: true,
        placeholderDomain: true,
      },
    }),
    // Same source as the Admin pools list, so both show the same numbers.
    prisma.$queryRaw<Array<{
      admin_account_id: string;
      used_licenses: number;
      free_licenses: number;
      snapshot_time: Date;
    }>>`
      SELECT admin_account_id, used_licenses, free_licenses, snapshot_time
      FROM current_license_status
      WHERE admin_account_id IN (${Prisma.join(adminIds)})
    `,
  ]);
  const licenseOf = new Map(licenses.map((l) => [l.admin_account_id, l]));

  // Group by adminId
  return admins.map((row) => {
    const {
      accessStatus,
      accessCheckedAt,
      workspaceUserCount,
      workspaceDomains,
      consoleEmail,
      isPlaceholder,
      placeholderEmail,
      placeholderDomain,
      ...a
    } = row;
    const identity = { impersonationEmail: a.impersonationEmail, consoleEmail, isPlaceholder, placeholderEmail, placeholderDomain };
    const myDomains = domains.filter((d) => d.adminAccountId === a.id);
    const myUsers = users.filter((u) => u.adminAccountId === a.id);

    const license = licenseOf.get(a.id);
    const usedLicenses = license ? Number(license.used_licenses) : null;
    const clientUsers = workspaceUserCount ?? null;
    const googleDomains = readWorkspaceDomains(workspaceDomains);
    const google: PoolGoogleState = {
      totalLicenses: a.totalLicenses,
      usedLicenses,
      freeLicenses: license ? Number(license.free_licenses) : null,
      syncedAt: license?.snapshot_time ?? null,
      clientUsers,
      // used counts our operator whenever its seat is not for sale (a legacy pool's
      // operator always; a recycled pool's unless the pool is idle with 2 or more
      // seats: while a client is placed or cancelled, when a hand-over could not delete
      // it, and on a 1-seat pool), so used minus the client users is our admin's seat.
      // On an idle recycled pool of 2 or more seats its seat is for sale, and while a
      // client holds the pool our operator is deleted: 0.
      ourAdminSeat:
        usedLicenses !== null && clientUsers !== null
          ? (Math.max(0, Math.min(1, usedLicenses - clientUsers)) as 0 | 1)
          : null,
      runsAsClientAdmin: runsAsClientAdmin(identity),
      runsAs: a.impersonationEmail,
      accessStatus,
      accessCheckedAt,
      primaryDomain: googleDomains.find((d) => d.isPrimary)?.domain ?? null,
      workspaceDomains: googleDomains,
    };

    const activeDomains = myDomains.filter((d) => d.status !== "cancelled");
    const cancelledDomains = myDomains.filter((d) => d.status === "cancelled");
    const activeUsers = myUsers.filter((u) => u.status !== "deleted");
    const cancelledUsers = myUsers.filter((u) => u.status === "deleted");

    return {
      admin: a,
      google,
      stats: {
        totalDomainsEver: myDomains.length,
        activeDomains: activeDomains.length,
        cancelledDomains: cancelledDomains.length,
        totalUsersEver: myUsers.length,
        activeUsers: activeUsers.length,
        cancelledUsers: cancelledUsers.length,
        uniqueClientsEver: new Set(myDomains.map((d) => d.order.client.id)).size,
        uniqueClientsActive: new Set(
          activeDomains.map((d) => d.order.client.id),
        ).size,
      },
      domains: myDomains.map((d) => ({
        id: d.id,
        domain: d.domain,
        status: d.status,
        verificationStatus: d.verificationStatus,
        seatsRequested: d.seatsRequested,
        addedAt: d.addedAt,
        removedAt: d.removedAt,
        durationDays:
          d.addedAt
            ? Math.floor(
                ((d.removedAt ?? new Date()).getTime() - d.addedAt.getTime()) /
                  86400_000,
              )
            : null,
        userCount: d.users.length,
        activeUserCount: d.users.filter((u) => u.status !== "deleted").length,
        order: d.order,
      })),
      users: myUsers.map((u) => ({
        id: u.id,
        email: u.email,
        fullName: u.fullName,
        status: u.status,
        provisionedAt: u.provisionedAt,
        deletedAt: u.deletedAt,
        durationDays:
          u.provisionedAt
            ? Math.floor(
                ((u.deletedAt ?? new Date()).getTime() -
                  u.provisionedAt.getTime()) /
                  86400_000,
              )
            : null,
        domain: u.orderDomain.domain,
        order: u.order,
      })),
    };
  });
}

/** Legacy client flow: an empty, reachable pool with a free seat (see poolEligibility). */
export async function pickBestAdminForProvision(): Promise<string | null> {
  const pick = (await listPoolCandidates()).find((c) => c.eligible && c.freeLicenses > 0);
  return pick?.id ?? null;
}
