import type { DnsAccount } from "@prisma/client";
import { prisma } from "../database.js";
import { logger } from "../logger.js";
import { openJson, sealJson, secretBoxReady } from "../secretBox.js";
import { getSetting } from "../../modules/settings/settings.service.js";
import { dnsAccountRef, type DnsAccountRefData } from "./refs.js";
import { createDnsProvider } from "./registry.js";
import { invalidateDnsCache } from "./resolve.js";
import { isDnsProviderKind, type DnsCredentials, type DnsProvider, type DnsProviderKind } from "./types.js";
import { tail4 } from "./util.js";

/**
 * Loading saved DNS accounts (decrypted) and the legacy Cloudflare key from Settings.
 * Credentials are decrypted here and live only inside each account's adapter: nothing
 * returned names a secret.
 */

/** Id of the account imported from the old Settings Cloudflare key (fixed, so two processes can't import it twice). */
export const LEGACY_SETTINGS_ACCOUNT_ID = "settings-cloudflare";

export interface LoadedDnsAccount extends DnsAccountRefData {
  isDefault: boolean;
  active: boolean;
  clientId: string | null;
  /** the adapter, built from the decrypted credentials */
  adapter: DnsProvider;
  /**
   * true for the in-memory account made from the old Settings key (no DnsAccount rows
   * yet). Its id names no row: never store it in a foreign key (OrderDomain.dnsAccountId).
   */
  legacy?: boolean;
}

/** Build the adapter for a saved row; null (logged, no secret) when it can't be read. */
function fromRow(row: DnsAccount): LoadedDnsAccount | null {
  if (!isDnsProviderKind(row.provider)) {
    logger.warn({ dnsAccountId: row.id, provider: row.provider }, "dns: account has an unknown provider; skipped");
    return null;
  }
  let creds: DnsCredentials;
  try {
    creds = openJson<DnsCredentials>(row.credentials);
  } catch (e) {
    logger.warn({ dnsAccountId: row.id, error: (e as Error).message }, "dns: account credentials could not be decrypted; skipped");
    return null;
  }
  if (!creds || typeof creds !== "object") {
    logger.warn({ dnsAccountId: row.id }, "dns: account credentials are not an object; skipped");
    return null;
  }
  // the row's authType is the source of truth for the sign-in mode
  const withMode: DnsCredentials = row.authType ? { ...creds, authType: row.authType } : creds;
  return {
    ...dnsAccountRef(row),
    isDefault: row.isDefault,
    active: row.active,
    clientId: row.clientId,
    adapter: createDnsProvider(row.provider as DnsProviderKind, withMode),
  };
}

async function settingsCloudflareKey(): Promise<{ email: string; apiKey: string } | null> {
  const [email, apiKey] = await Promise.all([getSetting("cloudflare_api_email"), getSetting("cloudflare_api_key")]);
  const e = email.trim();
  const k = apiKey.trim();
  return e && k ? { email: e, apiKey: k } : null;
}

/** The Settings key as an account, used only while dns_accounts has no rows at all. */
async function legacyAccount(): Promise<LoadedDnsAccount | null> {
  const key = await settingsCloudflareKey();
  if (!key) return null;
  return {
    ...dnsAccountRef({ id: LEGACY_SETTINGS_ACCOUNT_ID, label: "Cloudflare (Settings)", provider: "cloudflare" }),
    isDefault: true,
    active: true,
    clientId: null,
    adapter: createDnsProvider("cloudflare", { authType: "global_key", email: key.email, apiKey: key.apiKey }),
    legacy: true,
  };
}

/**
 * Active accounts, default ones first, then oldest first. When the dns_accounts table is
 * empty, the Cloudflare key in Settings (if any) is returned as one in-memory account.
 * An account whose credentials can't be decrypted is skipped (logged).
 */
export async function loadActiveDnsAccounts(): Promise<LoadedDnsAccount[]> {
  const rows = await prisma.dnsAccount.findMany({
    where: { active: true },
    orderBy: [{ isDefault: "desc" }, { createdAt: "asc" }, { id: "asc" }],
  });
  if (rows.length === 0) {
    // inactive rows count too: once accounts are managed, Settings is no longer read
    if ((await prisma.dnsAccount.count()) > 0) return [];
    const legacy = await legacyAccount();
    return legacy ? [legacy] : [];
  }
  return rows.map(fromRow).filter((a): a is LoadedDnsAccount => a !== null);
}

/** One account by id, active or not (null when missing or undecryptable). */
export async function loadDnsAccount(id: string): Promise<LoadedDnsAccount | null> {
  const row = await prisma.dnsAccount.findUnique({ where: { id } });
  if (row) return fromRow(row);
  if (id === LEGACY_SETTINGS_ACCOUNT_ID && (await prisma.dnsAccount.count()) === 0) return legacyAccount();
  return null;
}

/**
 * True when at least one active account (or the legacy Settings key) exists. Cheap (no
 * decryption): the order progress page asks it every few seconds. Saved accounts count
 * only when DATA_ENCRYPTION_KEY is set, since without it none of them can be read.
 */
export async function isDnsConfigured(): Promise<boolean> {
  const active = await prisma.dnsAccount.count({ where: { active: true } });
  if (active > 0) return secretBoxReady();
  if ((await prisma.dnsAccount.count()) > 0) return false;
  return (await settingsCloudflareKey()) !== null;
}

/**
 * At startup: when dns_accounts is empty and Settings holds a Cloudflare key, save it
 * as the default Cloudflare account "Our Cloudflare" (id LEGACY_SETTINGS_ACCOUNT_ID).
 * Idempotent and safe to run from several processes; needs DATA_ENCRYPTION_KEY (logs
 * and skips without it). The Settings keys are left as they are (an older build can
 * still use them after a rollback). No network call: the key is not tested here.
 */
export async function importSettingsCloudflareAccount(): Promise<void> {
  if ((await prisma.dnsAccount.count()) > 0) return;
  const key = await settingsCloudflareKey();
  if (!key) return;
  if (!secretBoxReady()) {
    logger.warn("dns: DATA_ENCRYPTION_KEY is not set, so the Cloudflare key in Settings was not moved to DNS accounts (it is still used from Settings)");
    return;
  }
  try {
    await prisma.dnsAccount.create({
      data: {
        id: LEGACY_SETTINGS_ACCOUNT_ID,
        provider: "cloudflare",
        authType: "global_key",
        label: "Our Cloudflare",
        credentials: sealJson({ email: key.email, apiKey: key.apiKey }),
        hint: `${key.email} · key ${tail4(key.apiKey)}`,
        isDefault: true,
        active: true,
      },
    });
    logger.info({ dnsAccountId: LEGACY_SETTINGS_ACCOUNT_ID }, "dns: the Cloudflare key from Settings is now the DNS account \"Our Cloudflare\"");
  } catch (e) {
    // another process imported it at the same moment
    if ((e as { code?: string }).code === "P2002") return;
    throw e;
  }
  invalidateDnsCache();
}

export type { DnsProviderKind };
