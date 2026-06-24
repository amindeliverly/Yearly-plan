import { prisma } from "../../lib/database.js";
import { ConflictError, NotFoundError } from "../../lib/errors.js";
import { callGoogleApi } from "../../lib/googleApiClient.js";
import type { AdminAccountStatus, Prisma } from "@prisma/client";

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

  return prisma.adminAccount.create({
    data: {
      displayName: input.displayName,
      primaryEmail: input.primaryEmail.toLowerCase(),
      domain,
      impersonationEmail: input.impersonationEmail.toLowerCase(),
      projectName: input.projectName || null,
      projectSheet: input.projectSheet || null,
      password: input.password || null,
      provider: input.provider || null,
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
}

export async function updateAdmin(id: string, input: UpdateAdminInput) {
  const data: Prisma.AdminAccountUpdateInput = {};
  if (input.displayName !== undefined) data.displayName = input.displayName;
  if (input.status !== undefined) data.status = input.status;
  if (input.totalLicenses !== undefined) data.totalLicenses = input.totalLicenses;
  if (input.notes !== undefined) data.notes = input.notes;
  if (input.customerId !== undefined) data.customerId = input.customerId;
  if (input.impersonationEmail !== undefined) {
    data.impersonationEmail = input.impersonationEmail.toLowerCase();
  }
  if (input.skuId !== undefined) data.skuId = input.skuId || null;
  if (input.productId !== undefined) data.productId = input.productId || null;
  if (input.projectName !== undefined) data.projectName = input.projectName || null;
  if (input.projectSheet !== undefined) data.projectSheet = input.projectSheet || null;
  if (input.provider !== undefined) data.provider = input.provider || null;
  if (input.adminCreatedAt !== undefined) {
    data.adminCreatedAt = parseAdminDate(input.adminCreatedAt) ?? null;
  }
  // Password: only overwrite when a non-empty value is supplied (blank = keep existing).
  if (input.password !== undefined && input.password !== "") {
    data.password = input.password;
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
  lastLoginTime: string | null;
  creationTime: string | null;
}

export interface WorkspaceUsersResult {
  ok: true;
  total: number;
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
    select: { id: true, impersonationEmail: true, customerId: true, totalLicenses: true },
  });
  if (!admin) throw new NotFoundError("Admin account");

  const customer = admin.customerId ?? "my_customer";
  const users: WorkspaceUser[] = [];
  let pageToken: string | undefined;
  let pages = 0;

  do {
    const res = await callGoogleApi(admin.impersonationEmail, async ({ directory }) =>
      directory.users.list({ customer, maxResults: 500, orderBy: "email", pageToken }),
    );
    for (const gu of res.data.users ?? []) {
      users.push({
        primaryEmail: gu.primaryEmail ?? "",
        fullName: gu.name?.fullName ?? null,
        suspended: gu.suspended === true,
        isAdmin: gu.isAdmin === true,
        lastLoginTime: gu.lastLoginTime ?? null,
        creationTime: gu.creationTime ?? null,
      });
    }
    pageToken = res.data.nextPageToken ?? undefined;
    pages++;
  } while (pageToken && pages < 30); // safety cap (~15k users) vs proxy timeout

  return {
    ok: true,
    total: users.length,
    totalLicenses: admin.totalLicenses,
    free: Math.max(0, admin.totalLicenses - users.length),
    customerId: customer,
    users,
  };
}

export interface ListAdminsQuery {
  status?: AdminAccountStatus;
  search?: string;
  limit?: number;
  offset?: number;
  orderBy?: "free_licenses_asc" | "free_licenses_desc" | "name";
}

export async function listAdmins(q: ListAdminsQuery = {}) {
  const limit = Math.min(q.limit ?? 50, 1000);
  const offset = q.offset ?? 0;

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
      a.admin_created_at
    FROM admin_accounts a
    LEFT JOIN current_license_status s ON s.admin_account_id = a.id
    WHERE
      (${q.status ?? null}::text IS NULL OR a.status::text = ${q.status ?? null})
      AND (${q.search ?? null}::text IS NULL OR a.display_name ILIKE '%' || ${q.search ?? null} || '%' OR a.domain ILIKE '%' || ${q.search ?? null} || '%' OR a.primary_email ILIKE '%' || ${q.search ?? null} || '%')
    ORDER BY
      CASE WHEN ${q.orderBy ?? "free_licenses_desc"} = 'free_licenses_asc' THEN COALESCE(s.free_licenses, a.total_licenses) END ASC,
      CASE WHEN ${q.orderBy ?? "free_licenses_desc"} = 'free_licenses_desc' THEN COALESCE(s.free_licenses, a.total_licenses) END DESC,
      CASE WHEN ${q.orderBy ?? "free_licenses_desc"} = 'name' THEN a.display_name END ASC
    LIMIT ${limit}
    OFFSET ${offset}
  `;

  const total = await prisma.adminAccount.count({
    where: {
      ...(q.status && { status: q.status }),
    },
  });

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

/**
 * Full usage history for one (or many) admin pools — every domain + every user
 * ever provisioned against this pool, with current status, dates, and the
 * client/order each belongs to.
 */
export async function getAdminUsage(adminIds: string[]) {
  if (adminIds.length === 0) return [];

  const [domains, users, admins] = await Promise.all([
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
      },
    }),
  ]);

  // Group by adminId
  return admins.map((a) => {
    const myDomains = domains.filter((d) => d.adminAccountId === a.id);
    const myUsers = users.filter((u) => u.adminAccountId === a.id);

    const activeDomains = myDomains.filter((d) => d.status !== "cancelled");
    const cancelledDomains = myDomains.filter((d) => d.status === "cancelled");
    const activeUsers = myUsers.filter((u) => u.status !== "deleted");
    const cancelledUsers = myUsers.filter((u) => u.status === "deleted");

    return {
      admin: a,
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

export async function pickBestAdminForProvision(): Promise<string | null> {
  const rows = await prisma.$queryRaw<Array<{ id: string; free_licenses: number }>>`
    SELECT a.id, COALESCE(s.free_licenses, a.total_licenses) AS free_licenses
    FROM admin_accounts a
    LEFT JOIN current_license_status s ON s.admin_account_id = a.id
    WHERE a.status = 'active'
      AND COALESCE(s.free_licenses, a.total_licenses) > 0
    ORDER BY free_licenses DESC, RANDOM()
    LIMIT 1
  `;
  return rows[0]?.id ?? null;
}
