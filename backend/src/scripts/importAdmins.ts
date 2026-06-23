/**
 * Bulk-import Google Workspace admin pools from a CSV file.
 *
 * Usage:
 *   npm run admins:import -- ./data/admins.csv
 *   npm run admins:import -- ./data/admins.csv --verify
 *
 * CSV format (header row required):
 *   displayName,projectName,projectSheet,primaryEmail,password,impersonationEmail,totalLicenses,adminCreatedAt,provider
 *   (domain is derived from primaryEmail; skuId/productId default from env; customerId comes from Google sync)
 *
 * Example:
 *   Pool-001,Acme Onboarding,https://docs.google.com/spreadsheets/d/abc,admin@pool001.com,Str0ngPass!,admin@pool001.com,20,2026-01-15,Provider A
 *   Pool-002,Beta Project,https://docs.google.com/spreadsheets/d/def,admin@pool002.com,An0therPass!,admin@pool002.com,20,2026-02-01,Provider B
 */
import fs from "node:fs/promises";
import path from "node:path";
import { parse } from "csv-parse/sync";
import { prisma } from "../lib/database.js";
import { createAdmin, deriveDomain } from "../modules/admins/admin.service.js";
import { syncAdminLicense } from "../modules/licenses/license.service.js";
import { callGoogleApi } from "../lib/googleApiClient.js";
import { logger } from "../lib/logger.js";

interface CsvRow {
  displayName: string;
  primaryEmail: string;
  impersonationEmail: string;
  projectName?: string;
  projectSheet?: string;
  password?: string;
  totalLicenses?: string;
  adminCreatedAt?: string;
  provider?: string;
}

async function main() {
  const args = process.argv.slice(2);
  const filePath = args.find((a) => !a.startsWith("--"));
  const verify = args.includes("--verify");

  if (!filePath) {
    console.error("Usage: npm run admins:import -- <path-to-csv> [--verify]");
    process.exit(1);
  }

  const absolute = path.resolve(filePath);
  console.log(`Reading ${absolute}`);

  const content = await fs.readFile(absolute, "utf8");
  const rows = parse(content, {
    columns: true,
    skip_empty_lines: true,
    trim: true,
  }) as CsvRow[];

  console.log(`Parsed ${rows.length} rows`);
  if (verify) {
    console.log("Verify mode ON — each admin will be DWD-tested before saving");
  }

  const results = {
    created: 0,
    skipped: 0,
    failed: 0,
    errors: [] as Array<{ row: CsvRow; error: string }>,
  };

  for (const [i, row] of rows.entries()) {
    const idx = `[${i + 1}/${rows.length}]`;
    const dom = row.primaryEmail ? deriveDomain(row.primaryEmail) : "";
    try {
      if (!row.displayName || !row.primaryEmail || !row.impersonationEmail) {
        throw new Error("Missing required fields (displayName/primaryEmail/impersonationEmail)");
      }
      if (!dom) {
        throw new Error("Could not derive domain from primaryEmail (missing '@'?)");
      }

      // Skip if already exists
      const existing = await prisma.adminAccount.findFirst({
        where: {
          OR: [
            { primaryEmail: row.primaryEmail.toLowerCase() },
            { domain: dom },
          ],
        },
      });
      if (existing) {
        console.log(`${idx} SKIP  ${dom} — already exists`);
        results.skipped++;
        continue;
      }

      // Optional: verify DWD
      if (verify) {
        try {
          await callGoogleApi(row.impersonationEmail.toLowerCase(), async ({ directory }) => {
            await directory.customers.get({ customerKey: "my_customer" });
          });
        } catch (err) {
          const e = err as { message?: string };
          throw new Error(`DWD verify failed: ${e.message ?? "unknown error"}`);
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
      });

      // Initial license sync (best-effort)
      try {
        const sync = await syncAdminLicense(admin.id);
        console.log(
          `${idx} OK    ${dom}  (${sync.used}/${sync.total} used, ${sync.free} free)`,
        );
      } catch (err) {
        const e = err as { message?: string };
        console.log(`${idx} OK    ${dom}  (saved, but license sync failed: ${e.message})`);
      }
      results.created++;
    } catch (err) {
      const e = err as { message?: string };
      console.log(`${idx} FAIL  ${dom || "(no domain)"}  — ${e.message}`);
      results.failed++;
      results.errors.push({ row, error: e.message ?? "unknown" });
    }
  }

  console.log("\n=== Import Summary ===");
  console.log(`Created: ${results.created}`);
  console.log(`Skipped: ${results.skipped}`);
  console.log(`Failed:  ${results.failed}`);
  if (results.errors.length > 0) {
    console.log("\nErrors:");
    for (const e of results.errors) {
      console.log(`  ${e.row.primaryEmail ? deriveDomain(e.row.primaryEmail) : "?"}: ${e.error}`);
    }
  }
}

main()
  .catch((err) => {
    logger.error({ err }, "import failed");
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
    process.exit(0);
  });
