import type { Request, Response } from "express";
import { z } from "zod";
import { parse as parseCsv } from "csv-parse/sync";
import {
  createAdmin,
  decommissionAdmin,
  deriveDomain,
  detectPoolType,
  getAdmin,
  getAdminUsage,
  hardDeleteAdmin,
  listAdmins,
  listWorkspaceUsers,
  updateAdmin,
} from "./admin.service.js";
import { writeAudit } from "../audit/audit.service.js";
import { callGoogleApi } from "../../lib/googleApiClient.js";
import { syncAdminLicense } from "../licenses/license.service.js";
import { licenseSyncQueue } from "../../lib/queues.js";
import { logger } from "../../lib/logger.js";
import { prisma } from "../../lib/database.js";
import { listPoolEvents } from "./poolEvent.service.js";
import { rotatePoolToPlaceholder } from "./adminRotation.service.js";
import { listPoolCandidates } from "./poolEligibility.js";
import { googleStatus } from "./poolOperator.js";
import { noteStaffSetOperatorPassword } from "./poolSecure.service.js";
import { enqueueAuditAndImport } from "../poolAudit/poolAudit.service.js";
import type { HandlerReply } from "../../lib/consoleJobs.js";

// "" -> undefined so blank optional form fields don't fail url/date validation.
const blankToUndef = (v: unknown) =>
  typeof v === "string" && v.trim() === "" ? undefined : v;
const optionalUrl = z.preprocess(blankToUndef, z.string().url().optional());
const optionalDate = z.preprocess(blankToUndef, z.coerce.date().optional());

const candidatesSchema = z.object({
  clientId: z.preprocess(blankToUndef, z.string().uuid().optional()),
  /** only this pool (its pool page shows whether, and why not, it takes a new client) */
  poolId: z.preprocess(blankToUndef, z.string().min(1).max(100).optional()),
});

/** Pools for the New Order picker: each marked eligible or not for this client, with the reason. */
export async function listPoolCandidatesController(req: Request, res: Response): Promise<void> {
  const { clientId, poolId } = candidatesSchema.parse(req.query);
  res.json({ items: await listPoolCandidates({ clientId: clientId ?? null, poolId }) });
}

export async function listPoolEventsController(req: Request, res: Response): Promise<void> {
  res.json(await listPoolEvents(req.params.id!));
}

export async function rotatePoolController(req: Request, res: Response): Promise<void> {
  const result = await rotatePoolToPlaceholder(req.params.id!, {
    actorId: req.user?.sub,
    actorEmail: req.user?.email,
  });
  await writeAudit({
    eventType: "admin_pool.rotated_to_placeholder",
    actorType: "staff",
    actorId: req.user?.sub,
    actorEmail: req.user?.email,
    targetType: "admin_account",
    targetId: req.params.id!,
    adminAccountId: req.params.id!,
    payload: { result },
  });
  res.json(result);
}

const createSchema = z.object({
  displayName: z.string().min(1),
  primaryEmail: z.string().email(),
  // domain is optional — derived from primaryEmail when omitted (still stored in DB).
  domain: z.string().min(1).optional(),
  impersonationEmail: z.string().email(),
  projectName: z.string().optional(),
  projectSheet: optionalUrl,
  password: z.string().optional(),
  provider: z.string().optional(),
  adminCreatedAt: optionalDate,
  customerId: z.string().optional(),
  totalLicenses: z.number().int().min(0).optional(),
  skuId: z.string().optional(),
  productId: z.string().optional(),
  notes: z.string().optional(),
  recoveryEmail: z.preprocess(blankToUndef, z.string().email().optional()),
  /** whose workspace this is; left out, detected from the super admin's domain */
  poolType: z.preprocess(blankToUndef, z.enum(["ours", "client"]).optional()),
});

const updateSchema = z.object({
  displayName: z.string().min(1).optional(),
  status: z.enum(["active", "suspended", "decommissioned"]).optional(),
  totalLicenses: z.number().int().min(0).optional(),
  notes: z.string().optional(),
  customerId: z.string().optional(),
  impersonationEmail: z.string().email().optional(),
  skuId: z.string().optional(),
  productId: z.string().optional(),
  projectName: z.string().optional(),
  projectSheet: optionalUrl,
  password: z.string().optional(),
  provider: z.string().optional(),
  adminCreatedAt: optionalDate,
  // Browser-automation (Change primary domain) credentials
  consoleEmail: z.string().optional(),
  consolePassword: z.string().optional(),
  recoveryEmail: z.string().optional(),
});

const listSchema = z.object({
  status: z.enum(["active", "suspended", "decommissioned"]).optional(),
  search: z.string().optional(),
  access: z
    .enum(["ok", "problem", "unchecked", "empty", "in_use", "admin_missing", "dwd_missing", "not_admin", "suspended", "error"])
    .optional(),
  limit: z.coerce.number().int().min(1).max(2000).optional(),
  offset: z.coerce.number().int().min(0).optional(),
  orderBy: z.enum(["free_licenses_asc", "free_licenses_desc", "name"]).optional(),
});

/**
 * Add one pool. Its type ("ours" | "client") is the request's poolType, else detected
 * from the super admin's domain (createAdmin). The answer is the new pool with poolType.
 */
export async function createAdminController(req: Request, res: Response): Promise<void> {
  const data = createSchema.parse(req.body);
  const admin = await createAdmin(data);
  const { password, ...auditData } = data;
  await writeAudit({
    eventType: "admin_account.created",
    actorType: "staff",
    actorId: req.user?.sub,
    actorEmail: req.user?.email,
    targetType: "admin_account",
    targetId: admin.id,
    targetLabel: admin.domain,
    adminAccountId: admin.id,
    payload: { ...auditData, poolType: admin.poolType, passwordProvided: Boolean(password) },
    ip: req.ip,
  });
  // Read the new workspace in the background: a client's workspace has its users (its
  // admin too) and domains recorded; a pool of ours is offered once it holds nothing else.
  await enqueueAuditAndImport([admin.id]).catch((err) =>
    logger.warn({ err, adminId: admin.id }, "import after add not queued"),
  );
  res.status(201).json(admin);
}

export async function updateAdminController(req: Request, res: Response): Promise<void> {
  const data = updateSchema.parse(req.body);
  const admin = await updateAdmin(req.params.id!, data);
  const { password, consolePassword, ...auditData } = data;
  // A new password for our operator of a recycled pool, which staff set in Google: from
  // now on only the system and staff know it (see poolSecure.service.ts).
  if (password) await noteStaffSetOperatorPassword(admin, req.user?.email);
  await writeAudit({
    eventType: "admin_account.updated",
    actorType: "staff",
    actorId: req.user?.sub,
    actorEmail: req.user?.email,
    targetType: "admin_account",
    targetId: admin.id,
    targetLabel: admin.domain,
    adminAccountId: admin.id,
    payload: { ...auditData, passwordChanged: Boolean(password), consolePasswordChanged: Boolean(consolePassword) },
    ip: req.ip,
  });
  const { password: _pw, consolePassword: _cpw, ...safe } = admin;
  res.json(safe);
}

export async function getAdminController(req: Request, res: Response): Promise<void> {
  const admin = await getAdmin(req.params.id!);
  // Never leak the stored secrets in the detail payload; expose only whether
  // they are set so the edit form can show a "set ✓" hint.
  const { password, consolePassword, ...rest } = admin;
  res.json({ ...rest, passwordSet: Boolean(password), consolePasswordSet: Boolean(consolePassword) });
}

export async function listAdminsController(req: Request, res: Response): Promise<void> {
  const q = listSchema.parse(req.query);
  const result = await listAdmins(q);
  res.json(result);
}

const verifySchema = z.object({
  impersonationEmail: z.string().email(),
});

/**
 * Test if DWD is properly granted in this admin's workspace.
 * Tries to fetch the customer info — fails if DWD not set up correctly. Either way it
 * also says which pool type the workspace looks like (detectedPoolType, with
 * poolTypeReason): "ours" when the super admin's domain is one of our System Domains or a
 * sub-domain of one, else "client".
 */
export async function verifyAdminController(req: Request, res: Response): Promise<void> {
  const { impersonationEmail } = verifySchema.parse(req.body);
  const detected = await detectPoolType(impersonationEmail);
  const poolTypeFacts = { detectedPoolType: detected.poolType, poolTypeReason: detected.reason };
  try {
    const customer = await callGoogleApi(impersonationEmail, async ({ directory }) => {
      return directory.customers.get({ customerKey: "my_customer" });
    });
    res.json({
      ok: true,
      customerId: customer.data.id,
      customerDomain: customer.data.customerDomain,
      ...poolTypeFacts,
    });
  } catch (err: unknown) {
    const e = err as { message?: string; code?: number; status?: number };
    logger.warn({ err, impersonationEmail }, "DWD verification failed");
    res.status(400).json({
      ok: false,
      error: e.message ?? "Verification failed",
      hint: "Check that DWD is granted with all required scopes in this workspace's admin console.",
      ...poolTypeFacts,
    });
  }
}

export async function verifyAndSyncController(req: Request, res: Response): Promise<void> {
  try {
    const result = await syncAdminLicense(req.params.id!);
    res.json({ ok: true, ...result });
  } catch (err: unknown) {
    const e = err as { message?: string };
    res.status(400).json({ ok: false, error: e.message ?? "Sync failed" });
  }
}

const detectSchema = z.object({ domain: z.string().min(3) });

/**
 * Scan all active admin pools to find whether the given domain is already
 * registered in one of them, as a domain or a domain alias. Returns the matching
 * pool if found.
 *
 * Useful when staff is creating an order: if a domain is already in pool X,
 * the order should target pool X instead of trying to add it again somewhere.
 *
 * Each pool's own domain list is read and searched. domains.get is not used: for a
 * domain that another Google Workspace holds, Google refuses it with 403 "Not
 * Authorized" instead of 404, so almost every pool read as "could not be checked".
 * Asks every active pool in Google; can take minutes, so it can run as a background job.
 */
export async function detectDomainController(req: Request): Promise<HandlerReply> {
  const { domain } = detectSchema.parse(req.body);
  const lower = domain.trim().toLowerCase();

  const admins = await prisma.adminAccount.findMany({
    where: { status: "active" },
    select: { id: true, displayName: true, domain: true, impersonationEmail: true, customerId: true },
  });

  // Read each pool's domains with limited concurrency
  const concurrency = 8;
  const matches: Array<{ adminId: string; displayName: string; verified: boolean }> = [];
  const errors: Array<{ adminId: string; displayName: string; error: string }> = [];

  let cursor = 0;
  async function worker() {
    while (cursor < admins.length) {
      const i = cursor++;
      const a = admins[i]!;
      try {
        const result = await callGoogleApi(a.impersonationEmail, async ({ directory }) => {
          return directory.domains.list({
            customer: a.customerId ?? "my_customer",
            fields: "domains(domainName,verified,domainAliases(domainAliasName,verified))",
          });
        });
        for (const d of result.data.domains ?? []) {
          const alias = d.domainAliases?.find((x) => x.domainAliasName?.toLowerCase() === lower);
          if (d.domainName?.toLowerCase() === lower || alias) {
            matches.push({
              adminId: a.id,
              displayName: a.displayName,
              verified: (alias ? alias.verified : d.verified) === true,
            });
            break;
          }
        }
      } catch (err) {
        const e = err as { message?: string };
        errors.push({
          adminId: a.id,
          displayName: a.displayName,
          error: e.message ?? `status ${googleStatus(err) ?? "unknown"}`,
        });
      }
    }
  }

  await Promise.all(
    Array.from({ length: Math.min(concurrency, admins.length) }, () => worker()),
  );

  return { body: { domain: lower, matches, scannedPools: admins.length, errors } };
}

const usageSchema = z.object({
  adminIds: z.array(z.string().uuid()).min(1).max(100),
});

export async function getUsageController(req: Request, res: Response): Promise<void> {
  // Single admin via path param
  const id = req.params.id;
  if (id) {
    const result = await getAdminUsage([id]);
    res.json(result[0] ?? null);
    return;
  }
  // Multi-admin via body
  const { adminIds } = usageSchema.parse(req.body);
  const result = await getAdminUsage(adminIds);
  res.json(result);
}

export async function hardDeleteAdminController(req: Request, res: Response): Promise<void> {
  const result = await hardDeleteAdmin(req.params.id!);
  await writeAudit({
    eventType: result.ok ? "admin_account.hard_deleted" : "admin_account.hard_delete_refused",
    actorType: "staff",
    actorId: req.user?.sub,
    actorEmail: req.user?.email,
    targetType: "admin_account",
    targetId: req.params.id!,
    payload: result,
    severity: result.ok ? "warning" : "info",
  });
  if (!result.ok) {
    res.status(409).json(result);
    return;
  }
  res.json(result);
}

const decommissionSchema = z.object({ force: z.boolean().optional() });

export async function decommissionAdminController(req: Request, res: Response): Promise<void> {
  const { force } = decommissionSchema.parse(req.body ?? {});
  const result = await decommissionAdmin(req.params.id!, force ?? false);
  await writeAudit({
    eventType: "admin_account.decommissioned",
    actorType: "staff",
    actorId: req.user?.sub,
    actorEmail: req.user?.email,
    targetType: "admin_account",
    targetId: req.params.id!,
    payload: { force, ...result },
    severity: result.activeOrderDomains > 0 ? "warning" : "info",
  });
  if (!result.ok) {
    res.status(409).json(result);
    return;
  }
  res.json(result);
}

interface BulkRow {
  displayName: string;
  primaryEmail: string;
  impersonationEmail: string;
  projectName?: string;
  projectSheet?: string;
  password?: string;
  totalLicenses?: string;
  adminCreatedAt?: string;
  provider?: string;
  recoveryEmail?: string;
  poolType?: string;
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const bulkImportSchema = z.object({
  csv: z.string().min(10),
  verify: z.boolean().optional(),
  autoSync: z.boolean().optional(),
});

/**
 * Bulk-create admin pools from CSV text.
 * Required columns: displayName, primaryEmail, impersonationEmail
 * Optional columns: projectName, projectSheet, password, totalLicenses, adminCreatedAt, provider,
 *   recoveryEmail, poolType ("ours" | "client"; empty: detected from the super admin's
 *   domain, see createAdmin)
 * A row whose pool already exists is skipped, except that a non-empty recoveryEmail is
 * saved onto the existing pool ("updated"), so a sheet can fill in recovery emails later.
 * Derived/auto: domain (from primaryEmail), skuId/productId (env defaults), customerId (Google sync).
 */
/** Can take minutes for a long CSV, so it can run as a background job. */
export async function bulkImportController(req: Request): Promise<HandlerReply> {
  const { csv, verify, autoSync } = bulkImportSchema.parse(req.body);

  let rows: BulkRow[];
  try {
    rows = parseCsv(csv, {
      columns: true,
      skip_empty_lines: true,
      trim: true,
    }) as BulkRow[];
  } catch (err) {
    const e = err as { message?: string };
    return { status: 400, body: { error: "csv_parse_error", message: e.message ?? "could not parse CSV" } };
  }

  const results: {
    total: number;
    created: number;
    updated: number;
    skipped: number;
    failed: number;
    /** new pools whose existing users are being imported in the background */
    importQueued: number;
    items: Array<{
      row: number;
      domain: string;
      status: "created" | "updated" | "skipped" | "failed";
      message?: string;
      adminId?: string;
      /** a created pool's type */
      poolType?: "ours" | "client";
    }>;
  } = { total: rows.length, created: 0, updated: 0, skipped: 0, failed: 0, importQueued: 0, items: [] };

  // Process rows with a bounded concurrency pool. Each row is a distinct
  // impersonation email (independent rate-limit bucket), so this is safe and
  // keeps the HTTP response well under the proxy timeout for large imports.
  const createdIds: string[] = [];
  let cursor = 0;
  const concurrency = 8;

  async function worker() {
    while (cursor < rows.length) {
      const i = cursor++;
      const row = rows[i]!;
      const lineNum = i + 2; // +2 because row 1 is header
      const dom = row.primaryEmail ? deriveDomain(row.primaryEmail) : "";
      try {
        if (!row.displayName || !row.primaryEmail || !row.impersonationEmail) {
          throw new Error("missing required field (displayName/primaryEmail/impersonationEmail)");
        }
        if (!dom) {
          throw new Error("could not derive domain from primaryEmail (missing '@'?)");
        }
        const recoveryEmail = row.recoveryEmail?.trim().toLowerCase() || undefined;
        if (recoveryEmail && !EMAIL_RE.test(recoveryEmail)) {
          throw new Error(`recoveryEmail "${row.recoveryEmail}" is not a valid email`);
        }
        const typed = row.poolType?.trim().toLowerCase() || undefined;
        if (typed && typed !== "ours" && typed !== "client") {
          throw new Error(`poolType "${row.poolType}" must be ours or client (or empty, to detect it)`);
        }
        const poolType = typed as "ours" | "client" | undefined;

        const existing = await prisma.adminAccount.findFirst({
          where: {
            OR: [{ primaryEmail: row.primaryEmail.toLowerCase() }, { domain: dom }],
          },
          select: { id: true, recoveryEmail: true },
        });
        if (existing) {
          if (recoveryEmail && recoveryEmail !== existing.recoveryEmail) {
            await prisma.adminAccount.update({ where: { id: existing.id }, data: { recoveryEmail } });
            results.updated++;
            results.items.push({
              row: lineNum,
              domain: dom,
              status: "updated",
              message: "already exists; recovery email saved",
              adminId: existing.id,
            });
          } else {
            results.skipped++;
            results.items.push({ row: lineNum, domain: dom, status: "skipped", message: "already exists" });
          }
          continue;
        }

        // Optional verify DWD before saving
        if (verify) {
          try {
            await callGoogleApi(row.impersonationEmail.toLowerCase(), async ({ directory }) => {
              await directory.customers.get({ customerKey: "my_customer" });
            });
          } catch (err) {
            throw new Error(`DWD verify failed: ${(err as Error).message}`);
          }
        }

        const admin = await createAdmin({
          displayName: row.displayName,
          primaryEmail: row.primaryEmail,
          domain: dom,
          impersonationEmail: row.impersonationEmail,
          projectName: row.projectName || undefined,
          projectSheet: row.projectSheet || undefined,
          password: row.password || undefined,
          provider: row.provider || undefined,
          adminCreatedAt: row.adminCreatedAt || undefined,
          totalLicenses: row.totalLicenses ? Number(row.totalLicenses) : undefined,
          recoveryEmail,
          poolType,
        });

        createdIds.push(admin.id);
        results.created++;
        results.items.push({ row: lineNum, domain: dom, status: "created", adminId: admin.id, poolType: admin.poolType });
      } catch (err) {
        const e = err as { message?: string };
        results.failed++;
        results.items.push({
          row: lineNum,
          domain: dom || "(no domain)",
          status: "failed",
          message: e.message ?? "unknown error",
        });
        logger.warn({ row: lineNum, domain: dom, err }, "bulk import row failed");
      }
    }
  }

  await Promise.all(Array.from({ length: Math.min(concurrency, rows.length) }, () => worker()));
  results.items.sort((a, b) => a.row - b.row);

  // License sync runs in the BACKGROUND via the queue so the response returns
  // fast even for hundreds of rows (no per-row Google call in the request path).
  if (autoSync && createdIds.length) {
    await licenseSyncQueue
      .addBulk(
        createdIds.map((id) => ({
          name: "sync-one",
          data: { adminAccountId: id },
          opts: { attempts: 3, backoff: { type: "exponential" as const, delay: 1000 } },
        })),
      )
      .catch((err) => logger.warn({ err }, "bulk import: licenseSync enqueue failed"));
  }

  // Every new pool: read its workspace. A client's workspace has the users already in it
  // recorded, its admin too (the CSV's totalLicenses is what was bought; the rest stays
  // free); a pool of ours is offered to new clients once it holds nothing else.
  if (createdIds.length) {
    const queued = await enqueueAuditAndImport(createdIds).catch((err) => {
      logger.warn({ err }, "bulk import: audit + import enqueue failed");
      return null;
    });
    results.importQueued = queued ? queued.queued + queued.alreadyQueued : 0;
  }

  await writeAudit({
    eventType: "admin_account.bulk_imported",
    actorType: "staff",
    actorId: req.user?.sub,
    actorEmail: req.user?.email,
    payload: { ...results, items: undefined },
    severity: results.failed > 0 ? "warning" : "info",
  });

  return { body: results };
}

/**
 * Reveal an admin pool's stored password. The route is gated by
 * requireRole("admin") so only admin/super_admin reach here (support/read_only
 * cannot). The password is NEVER part of list/detail payloads — this dedicated
 * endpoint is the only way to read it, and every reveal is audit-logged.
 */
export async function revealPasswordController(req: Request, res: Response): Promise<void> {
  const admin = await prisma.adminAccount.findUnique({
    where: { id: req.params.id! },
    select: { id: true, domain: true, password: true },
  });
  if (!admin) {
    res.status(404).json({ error: "not found" });
    return;
  }
  await writeAudit({
    eventType: "admin_account.password_revealed",
    actorType: "staff",
    actorId: req.user?.sub,
    actorEmail: req.user?.email,
    targetType: "admin_account",
    targetId: admin.id,
    targetLabel: admin.domain,
    adminAccountId: admin.id,
    severity: "warning",
    ip: req.ip,
  });
  res.json({ password: admin.password ?? null });
}

/**
 * List the admin pool's REAL Google Workspace users (live, via Directory API).
 * Returns a friendly 403 + hint when the workspace ACL forbids users.list even
 * with valid DWD (instead of a 500).
 */
export async function listWorkspaceUsersController(req: Request, res: Response): Promise<void> {
  try {
    const result = await listWorkspaceUsers(req.params.id!);
    res.json(result);
  } catch (err) {
    const e = err as { message?: string; httpStatus?: number; code?: number; status?: number };
    const status = e.httpStatus ?? e.code ?? e.status;
    if (status === 403) {
      res.status(403).json({
        ok: false,
        error: e.message ?? "Workspace denied users.list",
        hint: "This workspace's ACL forbids directory.users.list even with valid DWD. Grant a role with User read permission (admin.directory.user scope) in this workspace's admin console.",
      });
      return;
    }
    logger.warn({ err, adminId: req.params.id }, "workspace users fetch failed");
    res.status(400).json({ ok: false, error: e.message ?? "Failed to fetch workspace users" });
  }
}
