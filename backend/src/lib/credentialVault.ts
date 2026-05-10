import fs from "node:fs/promises";
import { config } from "./config.js";
import { logger } from "./logger.js";

export interface ServiceAccountKey {
  type: "service_account";
  project_id: string;
  private_key_id: string;
  private_key: string;
  client_email: string;
  client_id: string;
  token_uri?: string;
}

let cached: ServiceAccountKey | null = null;
let cachedAt: number = 0;
const CACHE_TTL_MS = 60 * 60 * 1000; // 1 hour

/**
 * Returns the single service account key used for all 1000 admin workspaces.
 * The key is loaded from Vault (production) or a local file (development).
 *
 * The same key impersonates different admins by changing the `sub` claim
 * in the JWT used to mint OAuth tokens.
 */
export async function getServiceAccountKey(): Promise<ServiceAccountKey> {
  if (cached && Date.now() - cachedAt < CACHE_TTL_MS) {
    return cached;
  }

  if (config.CREDENTIAL_SOURCE === "vault") {
    cached = await loadFromVault();
  } else {
    cached = await loadFromFile();
  }
  cachedAt = Date.now();
  return cached;
}

async function loadFromFile(): Promise<ServiceAccountKey> {
  if (!config.GOOGLE_SERVICE_ACCOUNT_KEY_PATH) {
    throw new Error(
      "GOOGLE_SERVICE_ACCOUNT_KEY_PATH is required when CREDENTIAL_SOURCE=file",
    );
  }
  const raw = await fs.readFile(config.GOOGLE_SERVICE_ACCOUNT_KEY_PATH, "utf8");
  const key = JSON.parse(raw) as ServiceAccountKey;
  if (key.type !== "service_account" || !key.private_key || !key.client_email) {
    throw new Error("Invalid service account key file");
  }
  logger.info({ client_email: key.client_email }, "loaded service account key from file");
  return key;
}

async function loadFromVault(): Promise<ServiceAccountKey> {
  if (!config.VAULT_ADDR || !config.VAULT_TOKEN || !config.VAULT_SECRET_PATH) {
    throw new Error(
      "VAULT_ADDR, VAULT_TOKEN, and VAULT_SECRET_PATH are required when CREDENTIAL_SOURCE=vault",
    );
  }
  const url = `${config.VAULT_ADDR}/v1/${config.VAULT_SECRET_PATH}`;
  const res = await fetch(url, {
    headers: { "X-Vault-Token": config.VAULT_TOKEN },
  });
  if (!res.ok) {
    throw new Error(`Vault request failed: ${res.status} ${res.statusText}`);
  }
  const json = (await res.json()) as { data: { data: ServiceAccountKey } };
  const key = json.data.data;
  if (key.type !== "service_account" || !key.private_key || !key.client_email) {
    throw new Error("Invalid service account key in Vault");
  }
  logger.info({ client_email: key.client_email }, "loaded service account key from vault");
  return key;
}

export function clearVaultCache(): void {
  cached = null;
  cachedAt = 0;
}
