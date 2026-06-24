import { prisma } from "../../lib/database.js";
import { ConflictError, NotFoundError } from "../../lib/errors.js";

export interface ListEmployeesQuery {
  search?: string;
  active?: boolean;
}

export interface CreateEmployeeInput {
  fullName: string;
  email: string;
  phone?: string;
  role?: string;
  joinedAt?: string;
  notes?: string;
}

export interface UpdateEmployeeInput {
  fullName?: string;
  email?: string;
  phone?: string | null;
  role?: string | null;
  isActive?: boolean;
  joinedAt?: string | null;
  notes?: string | null;
}

export async function listEmployees(q: ListEmployeesQuery = {}) {
  return prisma.employee.findMany({
    where: {
      ...(q.active !== undefined && { isActive: q.active }),
      ...(q.search && {
        OR: [
          { fullName: { contains: q.search, mode: "insensitive" } },
          { email: { contains: q.search, mode: "insensitive" } },
          { role: { contains: q.search, mode: "insensitive" } },
        ],
      }),
    },
    orderBy: [{ isActive: "desc" }, { fullName: "asc" }],
  });
}

export async function getEmployee(id: string) {
  const e = await prisma.employee.findUnique({ where: { id } });
  if (!e) throw new NotFoundError("Employee");
  return e;
}

export async function createEmployee(data: CreateEmployeeInput) {
  const email = data.email.trim().toLowerCase();
  const existing = await prisma.employee.findUnique({ where: { email } });
  if (existing) throw new ConflictError("An employee with this email already exists");

  return prisma.employee.create({
    data: {
      fullName: data.fullName.trim(),
      email,
      phone: data.phone?.trim() || null,
      role: data.role?.trim() || null,
      // Joined date defaults to the day the employee is added.
      joinedAt: data.joinedAt ? new Date(data.joinedAt) : new Date(),
      notes: data.notes?.trim() || null,
    },
  });
}

export async function updateEmployee(id: string, data: UpdateEmployeeInput) {
  await getEmployee(id);

  if (data.email !== undefined) {
    const email = data.email.trim().toLowerCase();
    const conflict = await prisma.employee.findFirst({
      where: { email, NOT: { id } },
    });
    if (conflict) throw new ConflictError("Another employee already uses this email");
  }

  return prisma.employee.update({
    where: { id },
    data: {
      ...(data.fullName !== undefined && { fullName: data.fullName.trim() }),
      ...(data.email !== undefined && { email: data.email.trim().toLowerCase() }),
      ...(data.phone !== undefined && { phone: data.phone?.trim() || null }),
      ...(data.role !== undefined && { role: data.role?.trim() || null }),
      ...(data.isActive !== undefined && { isActive: data.isActive }),
      ...(data.joinedAt !== undefined && {
        joinedAt: data.joinedAt ? new Date(data.joinedAt) : null,
      }),
      ...(data.notes !== undefined && { notes: data.notes?.trim() || null }),
    },
  });
}

export async function deactivateEmployee(id: string) {
  await getEmployee(id);
  return prisma.employee.update({
    where: { id },
    data: { isActive: false },
  });
}

export async function deleteEmployee(id: string) {
  await getEmployee(id);
  return prisma.employee.delete({ where: { id } });
}
