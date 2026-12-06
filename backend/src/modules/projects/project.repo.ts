import type { Prisma } from "@prisma/client";
import { prisma } from "../../lib/database.js";

type ProjectDb = Pick<Prisma.TransactionClient, "project">;

/**
 * Find-or-create for New Order, safe inside a transaction: an existing project of the
 * same name (exact first, then ignoring case, so "acme" joins "Acme") is reused,
 * otherwise one is created with the next free PRJ-#### code. Inserts with ON CONFLICT
 * DO NOTHING, because a failed INSERT would abort the caller's transaction.
 */
export async function findOrCreateProject(name: string, db: ProjectDb = prisma) {
  const trimmed = name.trim();
  if (!trimmed) return null;

  const find = async () =>
    (await db.project.findUnique({ where: { name: trimmed } })) ??
    (await db.project.findFirst({
      where: { name: { equals: trimmed, mode: "insensitive" } },
      orderBy: { createdAt: "asc" },
    }));
  const existing = await find();
  if (existing) return existing;

  // Next number after the highest code in use (a count can collide after a delete).
  const codes = await db.project.findMany({ where: { code: { startsWith: "PRJ-" } }, select: { code: true } });
  const top = codes.reduce((m, c) => Math.max(m, Number.parseInt(c.code.slice(4), 10) || 0), 0);
  for (let attempt = 0; attempt < 5; attempt++) {
    const code = `PRJ-${String(top + 1 + attempt).padStart(4, "0")}`;
    await db.project.createMany({ data: [{ name: trimmed, code }], skipDuplicates: true });
    const now = await find();
    if (now) return now;
    // nothing inserted and no such name: the code was taken meanwhile, try the next one
  }
  throw new Error(`Could not create project "${trimmed}"`);
}

/**
 * Find or create a Project row by name, generating a stable PRJ-#### code.
 * Called during admin creation / bulk import so every project name becomes a
 * first-class "project order" with an id + code. Kept dependency-free (only
 * prisma) to avoid a circular import with admin.service <-> projects.service.
 */
export async function upsertProjectByName(name: string) {
  const trimmed = name.trim();
  if (!trimmed) return null;

  const existing = await prisma.project.findUnique({ where: { name: trimmed } });
  if (existing) return existing;

  for (let attempt = 0; attempt < 5; attempt++) {
    const count = await prisma.project.count();
    const code = `PRJ-${String(count + 1 + attempt).padStart(4, "0")}`;
    try {
      return await prisma.project.create({ data: { name: trimmed, code } });
    } catch {
      // Either the name was created concurrently (return it) or the code
      // collided (loop with a bumped code).
      const now = await prisma.project.findUnique({ where: { name: trimmed } });
      if (now) return now;
    }
  }
  throw new Error(`Could not create project "${trimmed}"`);
}

export async function getProjectMetaByName(name: string) {
  const trimmed = name.trim();
  if (!trimmed) return null;
  return prisma.project.findUnique({ where: { name: trimmed } });
}
