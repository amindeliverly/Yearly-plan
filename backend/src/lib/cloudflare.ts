import { getSetting } from "../modules/settings/settings.service.js";
import { logger } from "./logger.js";

const CF_API = "https://api.cloudflare.com/client/v4";

// Cloudflare credentials are stored in the settings table (operator-managed via
// the dashboard). We use the account-wide "Global API Key" auth style
// (X-Auth-Email + X-Auth-Key) since that is what the operator provided.
async function creds(): Promise<{ email: string; key: string }> {
  const email = (await getSetting("cloudflare_api_email")).trim();
  const key = (await getSetting("cloudflare_api_key")).trim();
  if (!email || !key) {
    throw new Error("Cloudflare API credentials not configured (Settings → Cloudflare).");
  }
  return { email, key };
}

export async function isCloudflareConfigured(): Promise<boolean> {
  const email = (await getSetting("cloudflare_api_email")).trim();
  const key = (await getSetting("cloudflare_api_key")).trim();
  return !!(email && key);
}

interface CfResponse {
  success: boolean;
  errors?: Array<{ code: number; message: string }>;
  result?: unknown;
}

async function cf(method: string, path: string, body?: unknown): Promise<CfResponse> {
  const { email, key } = await creds();
  const res = await fetch(`${CF_API}${path}`, {
    method,
    headers: {
      "X-Auth-Email": email,
      "X-Auth-Key": key,
      "Content-Type": "application/json",
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = (await res.json()) as CfResponse;
  if (!data.success) {
    const msg = (data.errors ?? []).map((e) => `${e.code}: ${e.message}`).join("; ");
    throw new Error(`Cloudflare API error (${res.status}): ${msg || "unknown"}`);
  }
  return data;
}

/** Verify the stored credentials by calling /user. Returns the account email. */
export async function verifyCredentials(): Promise<{ ok: boolean; email?: string; error?: string }> {
  try {
    const data = await cf("GET", "/user");
    return { ok: true, email: (data.result as { email?: string })?.email };
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
}

export type ZoneCheck =
  | { state: "active"; zoneName: string }
  | { state: "pending"; zoneName: string; zoneStatus: string }
  | { state: "missing" }
  | { state: "not_configured" }
  | { state: "error"; error: string };

/**
 * Is `domain` (or the zone above it, for a sub-domain) a zone in the Cloudflare
 * account stored in Settings, and is it active? The recycle publishes each pool's
 * sub-domain verification TXT through that account.
 */
export async function checkZone(domain: string): Promise<ZoneCheck> {
  if (!(await isCloudflareConfigured())) return { state: "not_configured" };
  try {
    // walk up the labels the same way findZoneId does
    const labels = domain.toLowerCase().split(".");
    for (let i = 0; i <= labels.length - 2; i++) {
      const candidate = labels.slice(i).join(".");
      const data = await cf("GET", `/zones?name=${encodeURIComponent(candidate)}`);
      const zone = (data.result as Array<{ name: string; status: string }> | undefined)?.[0];
      if (!zone) continue;
      if (zone.status === "active") return { state: "active", zoneName: zone.name };
      return { state: "pending", zoneName: zone.name, zoneStatus: zone.status };
    }
    return { state: "missing" };
  } catch (e) {
    return { state: "error", error: (e as Error).message };
  }
}

/** Walk up the labels to find the Cloudflare zone that owns a (sub)domain. */
export async function findZoneId(domain: string): Promise<{ zoneId: string; zoneName: string } | null> {
  const labels = domain.toLowerCase().split(".");
  for (let i = 0; i <= labels.length - 2; i++) {
    const candidate = labels.slice(i).join(".");
    const data = await cf("GET", `/zones?name=${encodeURIComponent(candidate)}`);
    const arr = data.result as Array<{ id: string; name: string }> | undefined;
    if (arr?.length) return { zoneId: arr[0]!.id, zoneName: arr[0]!.name };
  }
  return null;
}

export async function findTxtRecords(
  zoneId: string,
  name: string,
): Promise<Array<{ id: string; content: string }>> {
  const data = await cf(
    "GET",
    `/zones/${zoneId}/dns_records?type=TXT&name=${encodeURIComponent(name)}`,
  );
  const arr = (data.result as Array<{ id: string; content: string }>) ?? [];
  // Cloudflare stores TXT content wrapped in quotes — strip them for comparison.
  return arr.map((r) => ({ id: r.id, content: r.content.replace(/^"|"$/g, "") }));
}

export async function addTxtRecord(zoneId: string, name: string, content: string): Promise<string> {
  const data = await cf("POST", `/zones/${zoneId}/dns_records`, {
    type: "TXT",
    name,
    content,
    ttl: 120,
  });
  return (data.result as { id: string }).id;
}

export async function deleteDnsRecord(zoneId: string, recordId: string): Promise<void> {
  await cf("DELETE", `/zones/${zoneId}/dns_records/${recordId}`);
}

/**
 * Ensure a google-site-verification TXT record exists (LIVE) for `domain`.
 * Idempotent — no-op if the exact record already exists. The record must stay
 * live for the life of the domain (Google un-verifies if it disappears).
 * Returns false if Cloudflare has no zone for the domain (caller falls back to
 * manual verification).
 */
export async function ensureGoogleVerificationTxt(domain: string, token: string): Promise<boolean> {
  const zone = await findZoneId(domain);
  if (!zone) {
    logger.warn({ domain }, "cloudflare: no zone found — cannot auto-add verification TXT");
    return false;
  }
  const existing = await findTxtRecords(zone.zoneId, domain);
  if (existing.some((r) => r.content === token)) return true;
  await addTxtRecord(zone.zoneId, domain, token);
  logger.info({ domain }, "cloudflare: verification TXT added");
  return true;
}

/** Remove any google-site-verification TXT records for `domain` (on cancel). */
export async function removeGoogleVerificationTxt(domain: string): Promise<void> {
  const zone = await findZoneId(domain);
  if (!zone) return;
  const recs = await findTxtRecords(zone.zoneId, domain);
  for (const r of recs) {
    if (/^google-site-verification=/.test(r.content)) {
      await deleteDnsRecord(zone.zoneId, r.id).catch((e) =>
        logger.warn({ err: e, domain }, "cloudflare: TXT delete failed"),
      );
    }
  }
}
