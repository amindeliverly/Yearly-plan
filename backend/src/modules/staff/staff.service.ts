import { prisma } from "../../lib/database.js";
import { ConflictError, ForbiddenError, NotFoundError } from "../../lib/errors.js";
import type { StaffRole } from "@prisma/client";

export interface ListStaffQuery {
  search?: string;
  role?: StaffRole;
  active?: boolean;
}

export async function listStaff(q: ListStaffQuery = {}) {
  return prisma.staffUser.findMany({
    where: {
      ...(q.role && { role: q.role }),
      ...(q.active !== undefined && { isActive: q.active }),
      ...(q.search && {
        OR: [
          { email: { contains: q.search, mode: "insensitive" } },
          { fullName: { contains: q.search, mode: "insensitive" } },
        ],
      }),
    },
    orderBy: [{ isActive: "desc" }, { createdAt: "desc" }],
  });
}

export async function getStaff(id: string) {
  const s = await prisma.staffUser.findUnique({ where: { id } });
  if (!s) throw new NotFoundError("Staff user");
  return s;
}

export interface CreateStaffInput {
  email: string;
  fullName?: string;
  role: StaffRole;
}

export async function createStaff(input: CreateStaffInput) {
  const lower = input.email.toLowerCase();
  const existing = await prisma.staffUser.findUnique({ where: { email: lower } });
  if (existing) {
    throw new ConflictError(`Staff user with email ${input.email} already exists`);
  }
  return prisma.staffUser.create({
    data: {
      email: lower,
      fullName: input.fullName ?? null,
      role: input.role,
      isActive: true,
    },
  });
}

export interface UpdateStaffInput {
  fullName?: string | null;
  role?: StaffRole;
  isActive?: boolean;
}

/**
 * Update staff. Critical safety guards:
 * - Don't let an actor demote/disable themselves (foot-gun).
 * - Don't let the LAST active super_admin be demoted or deactivated
 *   (would lock the system out of staff management).
 */
export async function updateStaff(
  id: string,
  input: UpdateStaffInput,
  actorId: string,
) {
  const target = await prisma.staffUser.findUnique({ where: { id } });
  if (!target) throw new NotFoundError("Staff user");

  if (id === actorId) {
    if (input.role !== undefined && input.role !== target.role) {
      throw new ForbiddenError("You cannot change your own role");
    }
    if (input.isActive === false) {
      throw new ForbiddenError("You cannot deactivate yourself");
    }
  }

  // Last super_admin guard
  const willLoseSuperAdmin =
    target.role === "super_admin" &&
    target.isActive &&
    ((input.role !== undefined && input.role !== "super_admin") ||
      input.isActive === false);

  if (willLoseSuperAdmin) {
    const otherSuperAdmins = await prisma.staffUser.count({
      where: { role: "super_admin", isActive: true, NOT: { id } },
    });
    if (otherSuperAdmins === 0) {
      throw new ForbiddenError(
        "Cannot demote or deactivate the last active super_admin. Promote someone else first.",
      );
    }
  }

  return prisma.staffUser.update({
    where: { id },
    data: {
      ...(input.fullName !== undefined && { fullName: input.fullName }),
      ...(input.role !== undefined && { role: input.role }),
      ...(input.isActive !== undefined && { isActive: input.isActive }),
    },
  });
}

/**
 * Soft-delete = set isActive=false. Hard-delete is not exposed because
 * staff_users.id is referenced by audit_logs.actor_id and provisioning_jobs.initiated_by.
 */
export async function deactivateStaff(id: string, actorId: string) {
  return updateStaff(id, { isActive: false }, actorId);
}
