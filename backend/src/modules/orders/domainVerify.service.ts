import { google } from "googleapis";
import { JWT } from "google-auth-library";
import { prisma } from "../../lib/database.js";
import { getServiceAccountKey } from "../../lib/credentialVault.js";
import { googleApiScopes } from "../../lib/config.js";
import { GoogleApiError, NotFoundError } from "../../lib/errors.js";
import { ensureGoogleVerificationTxt, isCloudflareConfigured } from "../../lib/cloudflare.js";
import { writeAudit } from "../audit/audit.service.js";

/**
 * Build a Site Verification API client. Note that DWD impersonation
 * still works the same — `subject` is the workspace's super-admin email.
 */
async function getVerificationClient(impersonationEmail: string) {
  const key = await getServiceAccountKey();
  const jwt = new JWT({
    email: key.client_email,
    key: key.private_key,
    scopes: googleApiScopes,
    subject: impersonationEmail,
  });
  await jwt.authorize();
  return google.siteVerification({ version: "v1", auth: jwt });
}

/**
 * Get a TXT-record verification token for a given domain. Once we have
 * this token, the staff sends it to the client; the client adds it as
 * a DNS TXT record at their domain provider.
 *
 * Returns the token string (e.g. "google-site-verification=ABC123XYZ").
 */
export async function generateVerificationToken(
  impersonationEmail: string,
  domain: string,
): Promise<string> {
  const client = await getVerificationClient(impersonationEmail);
  const res = await client.webResource.getToken({
    requestBody: {
      site: { type: "INET_DOMAIN", identifier: domain },
      verificationMethod: "DNS_TXT",
    },
  });
  const token = res.data.token;
  if (!token) {
    throw new GoogleApiError("Google did not return a verification token");
  }
  return token;
}

/**
 * Journal entries (audit log, on the order domain) saying whether its TXT record for
 * Google is published in the Cloudflare account saved in Settings. The order's progress
 * reads the newest one.
 */
export const DNS_RECORD_PUBLISHED = "order_domain.dns_record_published";
export const DNS_RECORD_NOT_PUBLISHED = "order_domain.dns_record_not_published";

/**
 * What publishing a verification TXT record came to: published (or there already),
 * Cloudflare not set up in Settings, the domain's zone not in that Cloudflare account
 * (the record has to be added by hand), or Cloudflare refused (`error`).
 */
export type TxtPublishResult =
  | { outcome: "published" | "not_configured" | "no_zone"; error?: undefined }
  | { outcome: "error"; error: unknown };

/**
 * Publish an order domain's verification TXT record in Cloudflare (kept live:
 * ensureGoogleVerificationTxt) and journal the outcome when it differs from the last one
 * journaled for the domain (Cloudflare not set up is not journaled: the progress reads
 * Settings). Never throws: a Cloudflare error comes back as the result.
 */
export async function publishVerificationTxt(
  od: { id: string; domain: string },
  token: string,
  adminAccountId: string | null,
): Promise<TxtPublishResult> {
  let result: TxtPublishResult;
  try {
    if (!(await isCloudflareConfigured())) return { outcome: "not_configured" };
    result = { outcome: (await ensureGoogleVerificationTxt(od.domain, token)) ? "published" : "no_zone" };
  } catch (e) {
    result = { outcome: "error", error: e };
  }
  await noteTxtOutcome(od, adminAccountId, result);
  return result;
}

async function noteTxtOutcome(od: { id: string; domain: string }, adminAccountId: string | null, r: TxtPublishResult): Promise<void> {
  const published = r.outcome === "published";
  const eventType = published ? DNS_RECORD_PUBLISHED : DNS_RECORD_NOT_PUBLISHED;
  const reason = published ? null : r.outcome;
  const error = r.outcome === "error" ? String((r.error as Error)?.message ?? r.error).slice(0, 300) : null;
  try {
    const last = await prisma.auditLog.findFirst({
      where: { targetType: "order_domain", targetId: od.id, eventType: { in: [DNS_RECORD_PUBLISHED, DNS_RECORD_NOT_PUBLISHED] } },
      orderBy: { createdAt: "desc" },
      select: { eventType: true, payload: true },
    });
    const p = (last?.payload ?? {}) as { reason?: unknown; error?: unknown };
    if (last && last.eventType === eventType && (p.reason ?? null) === reason && (p.error ?? null) === error) return;
  } catch {
    // journal it
  }
  await writeAudit({
    eventType,
    actorType: "system",
    targetType: "order_domain",
    targetId: od.id,
    targetLabel: od.domain,
    adminAccountId,
    severity: published ? "info" : "warning",
    payload: published ? { via: "cloudflare" } : { reason, ...(error ? { error } : {}) },
  });
}

/**
 * Ask Google to verify the domain. Google checks DNS — if the TXT record
 * is found, the resource is created and verification succeeds. If DNS
 * hasn't propagated yet, this fails.
 *
 * IMPORTANT: do NOT pass `owners` — the impersonation email is not yet
 * a verified owner of the customer domain, and Google will reject the
 * request with a generic "unexpected error". The owners field is filled
 * in BY Google after successful verification.
 *
 * After Site Verification succeeds, we re-fetch the workspace domain
 * record (admin directory) to confirm the verified flag is now true —
 * the two systems share verification state.
 */
export async function verifyDomain(
  impersonationEmail: string,
  domain: string,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const verification = await getVerificationClient(impersonationEmail);
  try {
    await verification.webResource.insert({
      verificationMethod: "DNS_TXT",
      requestBody: {
        site: { type: "INET_DOMAIN", identifier: domain },
      },
    });
  } catch (err: unknown) {
    const e = err as {
      message?: string;
      code?: number;
      errors?: Array<{ message?: string; reason?: string }>;
    };
    const reason = e.errors?.[0]?.reason;
    const detail = e.errors?.[0]?.message ?? e.message ?? "verification failed";
    if (reason === "verificationNotConfirmed" || /not.*verified/i.test(detail)) {
      return {
        ok: false,
        error: "DNS TXT record not found yet. Wait a few minutes for DNS to propagate, then retry.",
      };
    }
    return { ok: false, error: detail };
  }

  return { ok: true };
}

/**
 * Higher-level wrapper used by the controller — looks up the OrderDomain
 * row, calls verifyDomain, updates verification status, and on success
 * auto-provisions all pending users on that domain.
 */
export async function verifyOrderDomain(orderDomainId: string, actorEmail?: string) {
  const od = await prisma.orderDomain.findUnique({
    where: { id: orderDomainId },
    include: { adminAccount: true, order: { select: { orderNumber: true } } },
  });
  if (!od) throw new NotFoundError("OrderDomain");
  if (!od.adminAccount) throw new Error("No admin pool assigned");

  await prisma.orderDomain.update({
    where: { id: orderDomainId },
    data: { verificationStatus: "verifying" },
  });

  const result = await verifyDomain(od.adminAccount.impersonationEmail, od.domain);

  if (!result.ok) {
    await prisma.orderDomain.update({
      where: { id: orderDomainId },
      data: { verificationStatus: "pending_dns", verifyLastError: result.error },
    });
    await writeAudit({
      eventType: "order_domain.verify_failed",
      severity: "warning",
      actorType: "staff",
      actorEmail: actorEmail,
      targetType: "order_domain",
      targetId: od.id,
      targetLabel: od.domain,
      payload: { error: result.error },
    });
    return { ok: false as const, error: result.error };
  }

  await prisma.orderDomain.update({
    where: { id: orderDomainId },
    data: {
      verificationStatus: "verified",
      verifiedAt: new Date(),
      verifyLastError: null,
    },
  });
  await writeAudit({
    eventType: "order_domain.verified",
    actorType: "staff",
    actorEmail: actorEmail,
    targetType: "order_domain",
    targetId: od.id,
    targetLabel: od.domain,
    adminAccountId: od.adminAccountId,
    payload: { orderNumber: od.order.orderNumber },
  });

  // Now provision the pending users on this domain
  const { provisionUsersForDomain } = await import("./orderProvisioningEngine.js");
  const provisionResult = await provisionUsersForDomain(orderDomainId);

  return {
    ok: true as const,
    usersProvisioned: provisionResult.ok,
    usersFailed: provisionResult.failed,
    // users left pending (the pool's hand-over, a seat, a cancel running on the pool)
    usersHeld: provisionResult.held,
    ...(provisionResult.note ? { note: provisionResult.note } : {}),
  };
}

/**
 * Regenerate a verification token if the previous one is lost or expired.
 */
export async function regenerateToken(orderDomainId: string) {
  const od = await prisma.orderDomain.findUnique({
    where: { id: orderDomainId },
    include: { adminAccount: true },
  });
  if (!od) throw new NotFoundError("OrderDomain");
  if (!od.adminAccount) throw new Error("No admin pool assigned");

  const token = await generateVerificationToken(od.adminAccount.impersonationEmail, od.domain);
  await prisma.orderDomain.update({
    where: { id: orderDomainId },
    data: { verificationToken: token, verificationStatus: "pending_dns" },
  });
  return token;
}
