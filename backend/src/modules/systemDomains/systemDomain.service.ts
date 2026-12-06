import { prisma } from "../../lib/database.js";
import { ConflictError, NotFoundError } from "../../lib/errors.js";
import { checkZone } from "../../lib/dns/index.js";

// A base domain like "reachoutly-pool.com" (no protocol, no sub-domain prefix
// required, but sub-domains are allowed too).
const DOMAIN_RE = /^(?!-)[a-z0-9-]{1,63}(?<!-)(\.[a-z0-9-]{1,63})+$/i;

/**
 * System domains, each with its DNS state (which of our DNS accounts holds the zone, and
 * is it live): the recycle can only use a domain whose zone is active in one of them.
 */
export async function listSystemDomains() {
  const rows = await prisma.systemDomain.findMany({ orderBy: { createdAt: "desc" } });
  const items = await Promise.all(rows.map(async (d) => ({ ...d, dns: await checkZone(d.domain) })));
  return { items };
}

export async function createSystemDomain(input: {
  domain: string;
  label?: string;
  notes?: string;
}) {
  const domain = input.domain.trim().toLowerCase();
  if (!DOMAIN_RE.test(domain)) {
    throw new ConflictError(`"${input.domain}" is not a valid domain name.`);
  }
  const existing = await prisma.systemDomain.findUnique({ where: { domain } });
  if (existing) throw new ConflictError(`Domain ${domain} is already registered.`);
  return prisma.systemDomain.create({
    data: {
      domain,
      label: input.label?.trim() || null,
      notes: input.notes?.trim() || null,
    },
  });
}

export async function setSystemDomainActive(id: string, active: boolean) {
  const d = await prisma.systemDomain.findUnique({ where: { id } });
  if (!d) throw new NotFoundError("System domain");
  return prisma.systemDomain.update({ where: { id }, data: { active } });
}

export async function deleteSystemDomain(id: string) {
  const d = await prisma.systemDomain.findUnique({ where: { id } });
  if (!d) throw new NotFoundError("System domain");
  await prisma.systemDomain.delete({ where: { id } });
  return { ok: true };
}

/**
 * Pick an active system domain to mint a placeholder sub-domain from. Used by
 * the admin-rotation engine when a pool empties out. Returns null if none are
 * registered/active.
 */
export async function pickActiveSystemDomain() {
  // Only a domain whose DNS zone is live in one of our DNS accounts can carry pool
  // sub-domains (the verification record is published through that account).
  const domains = await prisma.systemDomain.findMany({
    where: { active: true },
    orderBy: { createdAt: "asc" },
  });
  for (const d of domains) {
    if ((await checkZone(d.domain)).state === "active") return d;
  }
  return null;
}

/**
 * The System Domain `domain` belongs to: the domain itself, or a System Domain it is a
 * sub-domain of, active or not ("active" only decides whether new recycle sub-domains are
 * made from it; an inactive System Domain is still ours). The longest match wins. Null
 * when the domain is none of ours.
 *   sub — `domain` is a sub-domain of the System Domain (not the System Domain itself)
 */
export async function ourSystemDomainOf(
  domain: string,
): Promise<{ domain: string; active: boolean; sub: boolean } | null> {
  const d = domain.trim().toLowerCase();
  if (!d) return null;
  const rows = await prisma.systemDomain.findMany({ select: { domain: true, active: true } });
  const match = rows
    .map((r) => ({ domain: r.domain.trim().toLowerCase(), active: r.active }))
    .filter((r) => r.domain && (d === r.domain || d.endsWith(`.${r.domain}`)))
    .sort((a, b) => b.domain.length - a.domain.length)[0];
  return match ? { domain: match.domain, active: match.active, sub: d !== match.domain } : null;
}
