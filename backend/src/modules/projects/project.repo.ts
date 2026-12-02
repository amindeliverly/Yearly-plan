import { prisma } from "../../lib/database.js";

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
