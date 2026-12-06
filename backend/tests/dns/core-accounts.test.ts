// Saved DNS accounts: decryption, order, the legacy Settings fallback and its import.
import crypto from "node:crypto";
import { check, section, summary } from "../lib/check";
import { prisma } from "../../src/lib/database";
import { redis } from "../../src/lib/redis";
import { openJson, sealJson } from "../../src/lib/secretBox";
import {
  LEGACY_SETTINGS_ACCOUNT_ID,
  importSettingsCloudflareAccount,
  isDnsConfigured,
  loadActiveDnsAccounts,
  loadDnsAccount,
} from "../../src/lib/dns/accounts";
import { CloudflareProvider } from "../../src/lib/dns/providers/cloudflare";

const EMAIL = "ops@deliverly.ai";
const KEY = "legacy-global-key-0123456789abcd";

async function setSettingsKey(on: boolean) {
  if (on) {
    await prisma.setting.upsert({ where: { key: "cloudflare_api_email" }, create: { key: "cloudflare_api_email", value: EMAIL }, update: { value: EMAIL } });
    await prisma.setting.upsert({ where: { key: "cloudflare_api_key" }, create: { key: "cloudflare_api_key", value: KEY }, update: { value: KEY } });
  } else {
    await prisma.setting.deleteMany({ where: { key: { in: ["cloudflare_api_email", "cloudflare_api_key"] } } });
  }
}

/** A value sealed under another DATA_ENCRYPTION_KEY: this server can't open it. */
function sealedWithOtherKey(): string {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv("aes-256-gcm", crypto.randomBytes(32), iv);
  const data = Buffer.concat([c.update('{"apiToken":"x"}', "utf8"), c.final()]);
  return "v1:" + Buffer.concat([iv, c.getAuthTag(), data]).toString("base64");
}

async function main() {
  await prisma.dnsAccount.deleteMany();
  await setSettingsKey(false);

  section("nothing set up");
  check("no accounts, no Settings key -> none", (await loadActiveDnsAccounts()).length === 0);
  check("isDnsConfigured false", (await isDnsConfigured()) === false);

  section("legacy fallback (empty table, key in Settings)");
  await setSettingsKey(true);
  const legacy = await loadActiveDnsAccounts();
  check("one in-memory account", legacy.length === 1, legacy.map((a) => a.id));
  const l = legacy[0]!;
  check("legacy id / label / flags", l.id === LEGACY_SETTINGS_ACCOUNT_ID && l.label === "Cloudflare (Settings)" && l.legacy === true && l.isDefault && l.provider === "cloudflare", {
    id: l.id,
    label: l.label,
    legacy: l.legacy,
  });
  check("legacy adapter is Cloudflare", l.adapter instanceof CloudflareProvider);
  check("isDnsConfigured true with the Settings key", (await isDnsConfigured()) === true);
  check("loadDnsAccount(legacy id) gives the legacy account", (await loadDnsAccount(LEGACY_SETTINGS_ACCOUNT_ID))?.legacy === true);

  section("import from Settings");
  await Promise.all([importSettingsCloudflareAccount(), importSettingsCloudflareAccount()]);
  await importSettingsCloudflareAccount();
  const rows = await prisma.dnsAccount.findMany();
  check("imported exactly once (run three times, two at once)", rows.length === 1, rows.length);
  const row = rows[0]!;
  check("row id / provider / authType / label / default", row.id === LEGACY_SETTINGS_ACCOUNT_ID && row.provider === "cloudflare" && row.authType === "global_key" && row.label === "Our Cloudflare" && row.isDefault && row.active, row);
  check("hint names the email and the key's last 4 only", row.hint === `${EMAIL} · key …${KEY.slice(-4)}`, row.hint);
  check("credentials are encrypted (no plaintext key)", !row.credentials.includes(KEY) && row.credentials.startsWith("v1:"));
  const creds = openJson<Record<string, string>>(row.credentials);
  check("credentials decrypt to the Settings key", creds.email === EMAIL && creds.apiKey === KEY);
  check("Settings keys left in place", (await prisma.setting.count({ where: { key: { in: ["cloudflare_api_email", "cloudflare_api_key"] } } })) === 2);
  const afterImport = await loadActiveDnsAccounts();
  check("the saved row replaces the in-memory account", afterImport.length === 1 && afterImport[0]!.id === LEGACY_SETTINGS_ACCOUNT_ID && !afterImport[0]!.legacy, afterImport.map((a) => [a.id, a.legacy]));

  section("legacy gone once a row exists");
  await prisma.dnsAccount.deleteMany();
  await prisma.dnsAccount.create({
    data: { provider: "cloudflare", label: "Turned off", credentials: sealJson({ apiToken: "t-000000001" }), authType: "token", active: false },
  });
  check("only an inactive row -> no accounts, no Settings fallback", (await loadActiveDnsAccounts()).length === 0);
  check("isDnsConfigured false with only an inactive row", (await isDnsConfigured()) === false);
  await importSettingsCloudflareAccount();
  check("import skips when the table has rows", (await prisma.dnsAccount.count()) === 1);
  check("loadDnsAccount(legacy id) is null once rows exist", (await loadDnsAccount(LEGACY_SETTINGS_ACCOUNT_ID)) === null);

  section("import skips without a key");
  await prisma.dnsAccount.deleteMany();
  await setSettingsKey(false);
  await importSettingsCloudflareAccount();
  check("no Settings key -> nothing imported", (await prisma.dnsAccount.count()) === 0);

  section("order and undecryptable rows");
  const t0 = Date.now();
  const old = await prisma.dnsAccount.create({
    data: { provider: "cloudflare", label: "Old", credentials: sealJson({ apiToken: "t-000000002" }), authType: "token", createdAt: new Date(t0 - 3000) },
  });
  const broken = await prisma.dnsAccount.create({
    data: { provider: "cloudflare", label: "Broken", credentials: sealedWithOtherKey(), authType: "token", createdAt: new Date(t0 - 2000) },
  });
  const newer = await prisma.dnsAccount.create({
    data: { provider: "cloudflare", label: "Newer", credentials: sealJson({ apiToken: "t-000000003" }), authType: "token", createdAt: new Date(t0 - 1000) },
  });
  const def = await prisma.dnsAccount.create({
    data: { provider: "cloudflare", label: "Default", credentials: sealJson({ apiToken: "t-000000004" }), authType: "token", isDefault: true, createdAt: new Date(t0) },
  });
  await prisma.dnsAccount.create({
    data: { provider: "nosuchprovider", label: "Unknown kind", credentials: sealJson({ apiKey: "x" }), createdAt: new Date(t0 - 500) },
  });
  const list = await loadActiveDnsAccounts();
  check("default first, then oldest; broken and unknown kinds skipped", JSON.stringify(list.map((a) => a.id)) === JSON.stringify([def.id, old.id, newer.id]), list.map((a) => a.label));
  check("loadDnsAccount(broken) is null", (await loadDnsAccount(broken.id)) === null);
  check("loadDnsAccount(missing) is null", (await loadDnsAccount("no-such-id")) === null);
  check("loaded account carries no credentials field", !("credentials" in (list[0] as object)));
  check("isDnsConfigured true with active rows", (await isDnsConfigured()) === true);
}

main()
  .catch((e) => check("no crash", false, String(e?.stack ?? e)))
  .finally(async () => {
    await prisma.dnsAccount.deleteMany().catch(() => {});
    await prisma.$disconnect();
    await redis.quit().catch(() => {});
    summary();
    process.exit(process.exitCode ?? 0);
  });
