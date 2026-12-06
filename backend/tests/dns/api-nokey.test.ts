// DNS accounts API without DATA_ENCRYPTION_KEY: saving or replacing a key is refused
// with a 503 before the provider is asked, and nothing is stored.
// The key is blanked (not deleted, so dotenv can't fill it from .env) before any module
// that reads config is loaded, hence the dynamic imports.
process.env.DATA_ENCRYPTION_KEY = "";

import { check, section, summary, throwsAsync, installFakeFetch, json } from "../lib/check";

const TOKEN = "cfTokenNOKEY-5555-eeee-secretK4u5";

async function main() {
  const { prisma } = await import("../../src/lib/database");
  const { secretBoxReady } = await import("../../src/lib/secretBox");
  const svc = await import("../../src/modules/dnsAccounts/dnsAccount.service");
  const actor = { id: "staff-1", email: "tester@deliverly.test", ip: null };
  let providerCalls = 0;
  const restore = installFakeFetch(() => {
    providerCalls++;
    return json(200, { success: true, errors: [], messages: [], result: { status: "active" } });
  });
  try {
    await prisma.dnsAccount.deleteMany({});

    section("without DATA_ENCRYPTION_KEY");
    check("secretBox reports not ready", secretBoxReady() === false);

    const e = await throwsAsync(() =>
      svc.createDnsAccount({ provider: "cloudflare", label: "Our Cloudflare", credentials: { apiToken: TOKEN } }, actor),
    );
    const err = e as (Error & { statusCode?: number }) | null;
    check("create -> 503", err?.statusCode === 503, err?.message);
    check("503 says DATA_ENCRYPTION_KEY is not set", (err?.message ?? "").includes("DATA_ENCRYPTION_KEY is not set on the server"), err?.message);
    check("503 never echoes the key", !(err?.message ?? "").includes(TOKEN));
    check("provider not asked", providerCalls === 0, providerCalls);
    check("nothing saved", (await prisma.dnsAccount.count()) === 0);

    const list = await svc.listDnsAccounts();
    check("list says encryption is not ready", list.encryptionReady === false && list.items.length === 0, list);

    // A row saved earlier (while the key was set) can still be renamed, but not re-keyed or tested.
    const row = await prisma.dnsAccount.create({
      data: { provider: "cloudflare", label: "Old", credentials: "v1:AAAA", authType: "token", isDefault: true },
    });
    const renamed = await svc.updateDnsAccount(row.id, { label: "Old renamed" }, actor);
    check("rename still works", renamed.label === "Old renamed");
    const e2 = (await throwsAsync(() =>
      svc.updateDnsAccount(row.id, { authType: "token", credentials: { apiToken: TOKEN } }, actor),
    )) as (Error & { statusCode?: number }) | null;
    check("key replacement -> 503", e2?.statusCode === 503, e2?.message);
    const e3 = (await throwsAsync(() => svc.testDnsAccount(row.id, actor))) as (Error & { statusCode?: number }) | null;
    check("test -> 503", e3?.statusCode === 503, e3?.message);
    check("provider still not asked", providerCalls === 0, providerCalls);
    const after = await prisma.dnsAccount.findUniqueOrThrow({ where: { id: row.id } });
    check("stored row untouched", after.credentials === "v1:AAAA");
  } finally {
    await prisma.dnsAccount.deleteMany({});
    await prisma.auditLog.deleteMany({ where: { eventType: { startsWith: "dns_account." } } });
    restore();
    await prisma.$disconnect();
  }
}

main()
  .catch((e) => check("no crash", false, String(e?.stack ?? e)))
  .finally(() => {
    summary();
    process.exit(process.exitCode ?? 0);
  });
