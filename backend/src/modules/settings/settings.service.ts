import { prisma } from "../../lib/database.js";
import { ValidationError } from "../../lib/errors.js";

// Operator-tunable defaults. Anything not stored in the settings table falls
// back to these.
const DEFAULTS: Record<string, string> = {
  // Days a cancelled client stays suspended (data retained) before the system
  // permanently deletes their users/domains and frees the pool.
  cancel_grace_days: "7",
  // Cloudflare Global API Key auth (used to auto-add domain-verification TXT
  // records). Stored server-side; the key is redacted when read back.
  cloudflare_api_email: "",
  cloudflare_api_key: "",
  // How many migration (primary-domain swap) browser workers run concurrently.
  // Bounded by VPS RAM/CPU — raise this after scaling the box. Tunable live.
  migration_concurrency: "2",
  // The DMARC record written for a new order domain that has none (_dmarc.<domain>).
  // {admin} is the domain's admin mailbox (its workspace admin, else its first user).
  dmarc_template: "v=DMARC1; p=none; rua=mailto:{admin}",
};

/** A saved DMARC template must be a DMARC record (null: fine, else why not). */
export function dmarcTemplateError(value: string): string | null {
  return /^v=DMARC1(\s*;|\s*$)/.test(value.trim()) ? null : "The DMARC template must start with v=DMARC1 (for example: v=DMARC1; p=none; rua=mailto:{admin}).";
}

/** The DMARC template; a saved one that is not a DMARC record (edited by hand) gives the default. */
export async function getDmarcTemplate(): Promise<string> {
  const v = (await getSetting("dmarc_template")).trim();
  return v && !dmarcTemplateError(v) ? v : DEFAULTS.dmarc_template!;
}

// Keys whose value must never be returned to the client (write-only secrets).
const SECRET_KEYS = new Set(["cloudflare_api_key"]);

export async function getSetting(key: string): Promise<string> {
  const row = await prisma.setting.findUnique({ where: { key } });
  return row?.value ?? DEFAULTS[key] ?? "";
}

export async function getCancelGraceDays(): Promise<number> {
  const n = parseInt(await getSetting("cancel_grace_days"), 10);
  return Number.isFinite(n) && n >= 0 ? n : 7;
}

export async function getMigrationConcurrency(): Promise<number> {
  const n = parseInt(await getSetting("migration_concurrency"), 10);
  return Number.isFinite(n) && n >= 1 ? Math.min(n, 32) : 2;
}

export async function setSetting(key: string, value: string) {
  if (key === "dmarc_template") {
    const error = dmarcTemplateError(value);
    if (error) throw new ValidationError(error);
    value = value.trim();
  }
  return prisma.setting.upsert({
    where: { key },
    create: { key, value },
    update: { value },
  });
}

export async function listSettings(): Promise<Record<string, string>> {
  const rows = await prisma.setting.findMany();
  const map: Record<string, string> = { ...DEFAULTS };
  for (const r of rows) map[r.key] = r.value;
  // Redact secrets — expose only whether they are set.
  for (const k of SECRET_KEYS) map[k] = map[k] ? "__set__" : "";
  return map;
}
