/**
 * Bulk-import Google Workspace admin pools from a CSV file.
 *
 * Usage:
 *   npm run admins:import -- ./data/admins.csv
 *   npm run admins:import -- ./data/admins.csv --verify
 *
 * CSV format (header row required):
 *   displayName,primaryEmail,domain,impersonationEmail,customerId,totalLicenses,notes
 *
 * Example:
 *   Pool-001,admin@pool001.com,pool001.com,admin@pool001.com,,20,
 *   Pool-002,admin@pool002.com,pool002.com,admin@pool002.com,C03ab12cd,20,Jan 2026 batch
 */
import fs from "node:fs/promises";
import path from "node:path";
import { parse } from "csv-parse/sync";
import { prisma } from "../lib/database.js";
import { createAdmin } from "../modules/admins/admin.service.js";
import { syncAdminLicense } from "../modules/licenses/license.service.js";
import { callGoogleApi } from "../lib/googleApiClient.js";
import { logger } from "../lib/logger.js";

interface CsvRow {
  displayName: string;
  primaryEmail: string;
  domain: string;
  impersonationEmail: string;
  customerId?: string;
  totalLicenses?: string;
  notes?: string;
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
    try {
      if (!row.displayName || !row.primaryEmail || !row.domain || !row.impersonationEmail) {
        throw new Error("Missing required fields");
      }

      // Skip if already exists
      const existing = await prisma.adminAccount.findFirst({
        where: {
          OR: [
            { primaryEmail: row.primaryEmail.toLowerCase() },
            { domain: row.domain.toLowerCase() },
          ],
        },
      });
      if (existing) {
        console.log(`${idx} SKIP  ${row.domain} — already exists`);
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
        domain: row.domain,
        impersonationEmail: row.impersonationEmail,
        customerId: row.customerId || undefined,
        totalLicenses: row.totalLicenses ? Number(row.totalLicenses) : undefined,
        notes: row.notes || undefined,
      });

      // Initial license sync (best-effort)
      try {
        const sync = await syncAdminLicense(admin.id);
        console.log(
          `${idx} OK    ${row.domain}  (${sync.used}/${sync.total} used, ${sync.free} free)`,
        );
      } catch (err) {
        const e = err as { message?: string };
        console.log(`${idx} OK    ${row.domain}  (saved, but license sync failed: ${e.message})`);
      }
      results.created++;
    } catch (err) {
      const e = err as { message?: string };
      console.log(`${idx} FAIL  ${row.domain ?? "(no domain)"}  — ${e.message}`);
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
      console.log(`  ${e.row.domain ?? "?"}: ${e.error}`);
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
