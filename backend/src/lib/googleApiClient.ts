import { google, admin_directory_v1, licensing_v1 } from "googleapis";
import { JWT } from "google-auth-library";
import { LRUCache } from "lru-cache";
import { getServiceAccountKey } from "./credentialVault.js";
import { googleApiLimiter } from "./rateLimiter.js";
import { config, googleApiScopes } from "./config.js";
import { logger } from "./logger.js";
import { GoogleApiError } from "./errors.js";

interface CachedClient {
  jwt: JWT;
  expiresAt: number;
}

const clientCache = new LRUCache<string, CachedClient>({
  max: 200,
  ttl: 55 * 60 * 1000,
});

/**
 * Builds (or returns cached) Google API JWT client impersonating the given
 * admin email. The same service account key is used for every admin —
 * only the `subject` (sub claim) changes per workspace.
 */
async function getJwtClient(impersonationEmail: string): Promise<JWT> {
  const cached = clientCache.get(impersonationEmail);
  if (cached && cached.expiresAt - Date.now() > 5 * 60 * 1000) {
    return cached.jwt;
  }

  const key = await getServiceAccountKey();
  const jwt = new JWT({
    email: key.client_email,
    key: key.private_key,
    scopes: googleApiScopes,
    subject: impersonationEmail,
  });

  await jwt.authorize();
  const expiresAt = jwt.credentials.expiry_date ?? Date.now() + 55 * 60 * 1000;
  clientCache.set(impersonationEmail, { jwt, expiresAt });
  return jwt;
}

/**
 * Drop the cached token of an account, so the next call signs in afresh. Used when an
 * account is deleted, created again under the same address, or just made an admin.
 */
export function forgetGoogleClient(impersonationEmail: string): void {
  clientCache.delete(impersonationEmail);
  clientCache.delete(impersonationEmail.trim().toLowerCase());
}

export interface AdminClients {
  directory: admin_directory_v1.Admin;
  licensing: licensing_v1.Licensing;
  impersonationEmail: string;
}

export async function getAdminClients(impersonationEmail: string): Promise<AdminClients> {
  const auth = await getJwtClient(impersonationEmail);
  return {
    directory: google.admin({ version: "directory_v1", auth }),
    licensing: google.licensing({ version: "v1", auth }),
    impersonationEmail,
  };
}

export interface RetryOptions {
  maxRetries?: number;
  baseDelayMs?: number;
}

/**
 * Wraps a Google API call with rate limiting + exponential backoff retry.
 */
export async function callGoogleApi<T>(
  impersonationEmail: string,
  fn: (clients: AdminClients) => Promise<T>,
  opts: RetryOptions = {},
): Promise<T> {
  const maxRetries = opts.maxRetries ?? 5;
  const baseDelayMs = opts.baseDelayMs ?? 500;

  let lastError: unknown;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    await googleApiLimiter.acquire(impersonationEmail);
    try {
      const clients = await getAdminClients(impersonationEmail);
      return await fn(clients);
    } catch (err: unknown) {
      lastError = err;
      const status = (err as { code?: number; status?: number })?.code ??
        (err as { code?: number; status?: number })?.status;
      // A cached token can outlive its account (deleted, or deleted and created again
      // under the same address by another process): sign in afresh once.
      if (status === 401 && attempt === 0) {
        forgetGoogleClient(impersonationEmail);
        continue;
      }
      const isRetryable = status === 429 || status === 500 || status === 502 || status === 503;
      if (!isRetryable || attempt === maxRetries) {
        break;
      }
      const jitter = Math.random() * 200;
      const wait = Math.pow(2, attempt) * baseDelayMs + jitter;
      logger.warn(
        { impersonationEmail, attempt, status, wait },
        "Google API retry",
      );
      await new Promise((r) => setTimeout(r, wait));
    }
  }

  const err = lastError as {
    message?: string;
    errors?: unknown;
    code?: number;
    status?: number;
    response?: { status?: number };
  };
  const wrapped = new GoogleApiError(err?.message ?? "Google API call failed", err?.errors);
  // Preserve the original Google HTTP status so callers can branch on it.
  (wrapped as { httpStatus?: number }).httpStatus =
    err?.code ?? err?.status ?? err?.response?.status;
  throw wrapped;
}

export const googleSku = {
  productId: config.GOOGLE_WORKSPACE_PRODUCT_ID,
  skuId: config.GOOGLE_WORKSPACE_SKU_ID,
};

/** Resolve SKU/product per admin pool, falling back to env defaults. */
export function skuFor(admin: { skuId?: string | null; productId?: string | null }) {
  return {
    productId: admin.productId ?? googleSku.productId,
    skuId: admin.skuId ?? googleSku.skuId,
  };
}
