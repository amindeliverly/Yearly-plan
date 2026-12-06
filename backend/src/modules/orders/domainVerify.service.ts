import { google } from "googleapis";
import { JWT } from "google-auth-library";
import { prisma } from "../../lib/database.js";
import { getServiceAccountKey } from "../../lib/credentialVault.js";
import { googleApiScopes } from "../../lib/config.js";
import { GoogleApiError, NotFoundError } from "../../lib/errors.js";
import { ensureGoogleVerificationTxt, isDnsConfigured, type DnsAccountRefData } from "../../lib/dns/index.js";
import { logger } from "../../lib/logger.js";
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
 * Google is published through a DNS account (Settings → DNS accounts). The order's
 * progress reads the newest one; its payload names the provider and the account, never
 * a key.
 */
export const DNS_RECORD_PUBLISHED = "order_domain.dns_record_published";
export const DNS_RECORD_NOT_PUBLISHED = "order_domain.dns_record_not_published";

/**
 * What publishing a verification TXT record came to: published (or there already), no
 * DNS account set up, the domain's zone in none of the DNS accounts (or not in the one
 * chosen for it: the record has to be added by hand), or the provider refused (`error`).
 * `account`: the DNS account that published it or was asked.
 */
export type TxtPublishResult =
  | { outcome: "published"; account: DnsAccountRefData; error?: undefined; /** this call added the record */ created?: boolean }
  | { outcome: "not_configured" | "no_zone"; account?: DnsAccountRefData; error?: undefined }
  | { outcome: "error"; error: unknown; account?: DnsAccountRefData };

/**
 * The DNS account a domain's record goes through: the one set on the domain, used
 * strictly (null: the resolver finds one). Except an account the resolver found and kept
 * on the domain (journaled `found`) that has since been turned off: null, so the resolver
 * looks again among the active ones. Only an account staff chose stays strict.
 */
export async function dnsAccountForDomain(od: { id: string; dnsAccountId: string | null }): Promise<string | null> {
  if (!od.dnsAccountId) return null;
  const row = await prisma.dnsAccount.findUnique({ where: { id: od.dnsAccountId }, select: { active: true } });
  if (row?.active !== false) return od.dnsAccountId;
  return (await foundByResolver(od.id, od.dnsAccountId)) ? null : od.dnsAccountId;
}

/** Was `dnsAccountId` kept on the domain because the resolver found it (not chosen by staff)? */
async function foundByResolver(orderDomainId: string, dnsAccountId: string): Promise<boolean> {
  const entries = await prisma.auditLog.findMany({
    where: { targetType: "order_domain", targetId: orderDomainId, eventType: DNS_RECORD_PUBLISHED },
    select: { payload: true },
  });
  return entries.some((e) => {
    const p = (e.payload ?? {}) as { found?: unknown; accountId?: unknown };
    return p.found === true && p.accountId === dnsAccountId;
  });
}

/**
 * Publish an order domain's verification TXT record (kept live:
 * ensureGoogleVerificationTxt) and journal the outcome when it differs from the last one
 * journaled for the domain (no DNS account set up is not journaled: the progress reads
 * that itself). The account chosen for the domain on New Order (od.dnsAccountId) is used
 * alone; without one the resolver finds the account that holds the zone, and the domain
 * keeps it from then on (until that account is turned off: dnsAccountForDomain). Never
 * throws: a provider error comes back as the result.
 * `od.dnsAccountId` undefined: read from the database.
 */
export async function publishVerificationTxt(
  od: { id: string; domain: string; dnsAccountId?: string | null },
  token: string,
  adminAccountId: string | null,
): Promise<TxtPublishResult> {
  const result = await publishAndNote(od, token, adminAccountId);
  // the domain's record rows (a new order domain's MX, SPF and DMARC start here); never throws
  const { noteVerificationRecord } = await import("./domainRecords.service.js");
  await noteVerificationRecord(od, token, result);
  return result;
}

async function publishAndNote(
  od: { id: string; domain: string; dnsAccountId?: string | null },
  token: string,
  adminAccountId: string | null,
): Promise<TxtPublishResult> {
  let result: TxtPublishResult;
  let found = false;
  try {
    const set =
      od.dnsAccountId !== undefined
        ? od.dnsAccountId
        : ((await prisma.orderDomain.findUnique({ where: { id: od.id }, select: { dnsAccountId: true } }))?.dnsAccountId ?? null);
    const chosen = await dnsAccountForDomain({ id: od.id, dnsAccountId: set });
    if (!chosen && !(await isDnsConfigured())) return { outcome: "not_configured" };
    const r = await ensureGoogleVerificationTxt(od.domain, token, { accountId: chosen });
    if (r.ok) {
      result = { outcome: "published", account: r.account, created: r.created };
      // remember the account that holds the zone (the cancel removes the record through
      // it), in place of a found one that was turned off; never the in-memory Settings
      // account, whose id names no row
      if (!chosen && !r.legacy) {
        found = true;
        await rememberDnsAccount(od, r.account.id, set);
      }
    } else result = { outcome: r.reason };
  } catch (e) {
    result = { outcome: "error", error: e };
  }
  await noteTxtOutcome(od, adminAccountId, result, found);
  return result;
}

async function rememberDnsAccount(od: { id: string; domain: string }, dnsAccountId: string, replacing: string | null): Promise<void> {
  try {
    // only while unchanged: a choice staff made meanwhile wins
    await prisma.orderDomain.updateMany({ where: { id: od.id, dnsAccountId: replacing }, data: { dnsAccountId } });
  } catch (e) {
    logger.warn({ err: e, domain: od.domain }, "saving the domain's DNS account failed");
  }
}

/**
 * `found`: the resolver found the account (none was set on the domain, or a found one was
 * turned off); the entry says so, which tells a found account from one staff chose
 * (dnsAccountForDomain).
 */
async function noteTxtOutcome(
  od: { id: string; domain: string },
  adminAccountId: string | null,
  r: TxtPublishResult,
  found = false,
): Promise<void> {
  const published = r.outcome === "published";
  const eventType = published ? DNS_RECORD_PUBLISHED : DNS_RECORD_NOT_PUBLISHED;
  const reason = published ? null : r.outcome;
  const error = r.outcome === "error" ? String((r.error as Error)?.message ?? r.error).slice(0, 300) : null;
  const accountId = r.account?.id ?? null;
  try {
    const last = await prisma.auditLog.findFirst({
      where: { targetType: "order_domain", targetId: od.id, eventType: { in: [DNS_RECORD_PUBLISHED, DNS_RECORD_NOT_PUBLISHED] } },
      orderBy: { createdAt: "desc" },
      select: { eventType: true, payload: true },
    });
    const p = (last?.payload ?? {}) as { reason?: unknown; error?: unknown; accountId?: unknown; found?: unknown };
    if (
      last &&
      last.eventType === eventType &&
      (p.reason ?? null) === reason &&
      (p.error ?? null) === error &&
      (!published || ((p.accountId ?? null) === accountId && (!found || p.found === true)))
    ) {
      return;
    }
  } catch {
    // journal it
  }
  // the provider and the account by name (never a key)
  const via = r.account
    ? { provider: r.account.provider, providerLabel: r.account.providerLabel, account: r.account.label, accountId }
    : {};
  await writeAudit({
    eventType,
    actorType: "system",
    targetType: "order_domain",
    targetId: od.id,
    targetLabel: od.domain,
    adminAccountId,
    severity: published ? "info" : "warning",
    payload: published ? { ...via, ...(found ? { found: true } : {}) } : { reason, ...via, ...(error ? { error } : {}) },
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
