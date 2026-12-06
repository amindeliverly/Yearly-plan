import type { Prisma } from "@prisma/client";
import { prisma } from "../../lib/database.js";
import { callGoogleApi } from "../../lib/googleApiClient.js";
import { ConflictError, NotFoundError } from "../../lib/errors.js";
import { logger } from "../../lib/logger.js";
import { generateTemporaryPassword } from "../../lib/passwords.js";
import { pickActiveSystemDomain } from "../systemDomains/systemDomain.service.js";
import { recordPoolEvent } from "./poolEvent.service.js";
import {
  googleStatus,
  isLegacyPool,
  isRecycledPool,
  isRunAsEmail,
  legacyPlaceholderEmail,
  operatorOnSubdomain,
} from "./poolOperator.js";
import { generateVerificationToken, verifyDomain } from "../orders/domainVerify.service.js";
import { ensureGoogleVerificationTxt, isDnsConfigured } from "../../lib/dns/index.js";

interface Actor {
  actorId?: string;
  actorEmail?: string;
}

/**
 * A live order domain: one that is still in its pool's workspace, whatever happened to
 * its users. A 'failed' domain is live (it was added to Google, and the users that did
 * get created are the client's); only a cancel that removed it ends it. The same rule
 * as the pool picker's (poolEligibility.ts: status <> 'cancelled' AND removed_at IS NULL).
 */
export const LIVE_ORDER_DOMAIN = {
  status: { not: "cancelled" },
  removedAt: null,
} as const satisfies Prisma.OrderDomainWhereInput;

/**
 * True when a pool has no client footprint left. Such a pool is "available".
 *   recycled pool: no live order domain (a 'failed' one included), no order user the
 *     records still show in Google on a domain that was not removed from it, and no
 *     un-removed client domain
 *   legacy pool: as before (I5): no order domain that is not cancelled or failed, and no
 *     un-removed client domain
 */
export async function isPoolEmpty(adminAccountId: string): Promise<boolean> {
  const pool = await prisma.adminAccount.findUnique({
    where: { id: adminAccountId },
    select: { impersonationEmail: true, consoleEmail: true, isPlaceholder: true, placeholderEmail: true, placeholderDomain: true },
  });
  if (pool && !isRecycledPool(pool)) {
    const [activeOrderDomains, activeClientDomains] = await Promise.all([
      prisma.orderDomain.count({ where: { adminAccountId, status: { notIn: ["cancelled", "failed"] } } }),
      prisma.clientDomain.count({ where: { adminAccountId, removedAt: null } }),
    ]);
    return activeOrderDomains === 0 && activeClientDomains === 0;
  }
  const [liveOrderDomains, liveUsers, activeClientDomains] = await Promise.all([
    prisma.orderDomain.count({ where: { adminAccountId, ...LIVE_ORDER_DOMAIN } }),
    prisma.orderUser.count({
      where: { adminAccountId, status: { in: ["active", "pending"] }, orderDomain: { removedAt: null } },
    }),
    prisma.clientDomain.count({ where: { adminAccountId, removedAt: null } }),
  ]);
  return liveOrderDomains === 0 && liveUsers === 0 && activeClientDomains === 0;
}

/**
 * After a cancellation, if the pool has emptied out, mark it available again:
 * stamp idleSince, detach the project, and journal the event. Non-destructive —
 * the pool's existing super-admin (impersonationEmail) is left untouched, so
 * DWD is never at risk. Seat-count treats an idle/placeholder pool as free.
 */
export async function markPoolIdleIfEmpty(adminAccountId: string, _actor: Actor = {}): Promise<void> {
  const empty = await isPoolEmpty(adminAccountId);
  if (!empty) return;

  const admin = await prisma.adminAccount.findUnique({ where: { id: adminAccountId } });
  if (!admin) return;
  // already marked idle (a recycled pool our operator runs also carries isPlaceholder)
  if (admin.idleSince && (admin.isPlaceholder || !operatorOnSubdomain(admin))) return;

  await prisma.adminAccount.update({
    where: { id: adminAccountId },
    data: {
      idleSince: admin.idleSince ?? new Date(),
      projectId: null,
      projectName: null,
      // A recycled pool is free again with only our operator left on its sub-domain.
      ...(operatorOnSubdomain(admin) ? { isPlaceholder: true } : {}),
    },
  });

  await recordPoolEvent({
    adminAccountId,
    eventType: "pool_available",
    detail: "All clients cancelled — pool returned to the available pool.",
  });
}

/**
 * A new client is landing on this pool (called before its users are created): clear
 * the idle markers.
 *
 * A legacy "Reset to available" placeholder is a separate account; that one is
 * deleted. On a recycled pool nothing happens to our operator here: once the client's
 * admin works, the placement hands the pool over to it and deletes our operator (see
 * poolHandover.service.ts). The sub-domain stays the workspace primary, so
 * placeholderDomain is kept and never has to be added or verified again.
 */
export async function reclaimPoolForOrder(adminAccountId: string): Promise<void> {
  const admin = await prisma.adminAccount.findUnique({ where: { id: adminAccountId } });
  if (!admin) return;

  const separatePlaceholder = legacyPlaceholderEmail(admin);
  if (separatePlaceholder) {
    // The placeholder is a super-admin, and Google refuses to delete one: demote it first.
    try {
      await callGoogleApi(admin.impersonationEmail, async ({ directory }) => {
        await directory.users.makeAdmin({ userKey: separatePlaceholder, requestBody: { status: false } });
      });
      await callGoogleApi(admin.impersonationEmail, async ({ directory }) => {
        await directory.users.delete({ userKey: separatePlaceholder });
      });
    } catch (e) {
      if (googleStatus(e) !== 404) {
        logger.warn({ err: e }, "placeholder delete on reclaim failed");
        await recordPoolEvent({
          adminAccountId,
          eventType: "placeholder_remove_failed",
          adminEmail: separatePlaceholder,
          detail: `The idle-pool placeholder admin ${separatePlaceholder} could not be deleted when the pool was reused (${(e as Error).message}); delete it in the Google Admin console.`.slice(0, 1000),
        });
      }
    }
  }

  if (admin.isPlaceholder || admin.idleSince) {
    await prisma.adminAccount.update({
      where: { id: adminAccountId },
      data: {
        isPlaceholder: false,
        idleSince: null,
        // Only the legacy placeholder's bookkeeping is dropped. A recycled pool keeps its
        // operator address and its permanent sub-domain.
        ...(separatePlaceholder ? { placeholderEmail: null, placeholderDomain: null } : {}),
      },
    });
    await recordPoolEvent({
      adminAccountId,
      eventType: "pool_reclaimed",
      detail: operatorOnSubdomain(admin)
        ? "Pool reused by a new order. Once the client's admin works, the pool is handed over to it and our admin is removed, freeing its seat."
        : "Pool reused by a new order.",
    });
  }
}

/**
 * Create a placeholder super-admin on an emptied pool so the workspace keeps a
 * super-admin (a Google workspace must always have one) while idle — counted as
 * a free/available seat.
 *
 * Guardrails: the new admin is created AND granted super-admin BEFORE anything
 * is torn down, and the pool's existing impersonation super-admin is left in
 * place, so the pool can never end up with zero admins.
 *
 * Placeholder domain: prefers a registered System Domain sub-domain
 * (avail-<pool>.<systemdomain>); falls back to the pool's own already-verified
 * primary domain when no system domain is registered (avoids per-pool DNS
 * verification). NOTE: a freshly-added system sub-domain must be DNS-verified in
 * the workspace before user creation succeeds — surfaced as a warning here.
 *
 * Refused (nothing changed) on a recycled pool, on a client's own workspace and on an
 * old-style (legacy) pool: since pools of ours on our own sub-domain are the only ones
 * that take new clients, a reset has no use left on any of them.
 */
export async function rotatePoolToPlaceholder(adminAccountId: string, _actor: Actor = {}) {
  const admin = await prisma.adminAccount.findUnique({ where: { id: adminAccountId } });
  if (!admin) throw new NotFoundError("Admin account");
  if (admin.isPlaceholder) {
    return { ok: true, alreadyPlaceholder: true, placeholderEmail: admin.placeholderEmail };
  }
  // A recycled pool returns to available by itself when its client is cancelled, and
  // a placeholder here would overwrite the sub-domain and our operator's address.
  if (isRecycledPool(admin)) {
    throw new ConflictError(
      "This pool already has its system sub-domain: it becomes available by itself when its client is cancelled.",
    );
  }
  // A client's own workspace added as such is recycled into a pool of ours when its
  // client is cancelled (a pool_recycle task), never reset by hand.
  if (admin.addedAs === "client") {
    throw new ConflictError(
      "This is a client's own workspace: when its client is cancelled, the system recycles it into a pool of ours (our sub-domain made primary, our admin created, the client's users and domains removed). It is never reset by hand.",
    );
  }
  // An old-style pool stays as it is (its data is never changed by the system), and a
  // reset would not let it take a new client anyway: only pools of ours on our own
  // sub-domain do.
  if (isLegacyPool(admin)) {
    throw new ConflictError(
      "This is an old-style pool (added before pool types existed). Old pools stay as they are, and a reset would not let it take a new client anyway: only pools of ours on our own sub-domain take new clients. Nothing was changed.",
    );
  }

  const sys = await pickActiveSystemDomain();
  const short = adminAccountId.slice(0, 8);
  const placeholderDomain = sys ? `avail-${short}.${sys.domain}` : admin.domain;
  const placeholderEmail = `avail-${short}@${placeholderDomain}`;
  const password = generateTemporaryPassword();

  // 1. (system-domain mode only) add the placeholder sub-domain to the pool.
  if (sys) {
    await callGoogleApi(admin.impersonationEmail, async ({ directory }) => {
      await directory.domains.insert({
        customer: admin.customerId ?? "my_customer",
        requestBody: { domainName: placeholderDomain },
      });
    }).catch((e) =>
      logger.warn(
        { err: e, placeholderDomain },
        "placeholder sub-domain insert failed (likely needs DNS verification)",
      ),
    );
  }

  // 2. create the placeholder user.
  await callGoogleApi(admin.impersonationEmail, async ({ directory }) => {
    await directory.users.insert({
      requestBody: {
        primaryEmail: placeholderEmail,
        name: { givenName: "Available", familyName: "Pool" },
        password,
        changePasswordAtNextLogin: false,
      },
    });
  });

  // 3. grant it super-admin so the workspace always has an admin.
  await callGoogleApi(admin.impersonationEmail, async ({ directory }) => {
    await directory.users.makeAdmin({ userKey: placeholderEmail, requestBody: { status: true } });
  });

  // 4. mark idle + track the placeholder. impersonationEmail is left unchanged
  //    (still a valid super-admin) so DWD is never interrupted.
  await prisma.adminAccount.update({
    where: { id: adminAccountId },
    data: {
      isPlaceholder: true,
      placeholderEmail,
      placeholderDomain,
      idleSince: new Date(),
      projectId: null,
      projectName: null,
    },
  });

  await recordPoolEvent({
    adminAccountId,
    eventType: "rotated_to_placeholder",
    adminEmail: placeholderEmail,
    detail: `Placeholder super-admin created on ${placeholderDomain}; pool available.`,
  });

  return { ok: true, placeholderEmail };
}


// ─────────────────────────────────────────────────────────────────────────────
// Primary-domain recycle — building blocks (used by the migration runner).
//
// A client's own workspace starts with the CLIENT's domain as the workspace PRIMARY.
// Google won't delete a primary domain, so before the client domain can be removed the
// primary must move onto a permanent system sub-domain (avail-<pool>.<sys>). There is NO
// API for the swap — it needs browser automation — and a freshly added sub-domain
// takes time to verify, so the migration runner drives these steps with retries (a
// pool_recycle task, poolRecycle.service.ts; primary_swap tasks stored before it).
// ─────────────────────────────────────────────────────────────────────────────

export type AdminRow = NonNullable<Awaited<ReturnType<typeof prisma.adminAccount.findUnique>>>;

/** The pool's PERMANENT system sub-domain; persisted in placeholderDomain once chosen. */
export async function resolveSystemSubdomain(admin: AdminRow): Promise<string | null> {
  if (admin.placeholderDomain) return admin.placeholderDomain;
  const sys = await pickActiveSystemDomain();
  if (!sys) return null;
  return `avail-${admin.id.slice(0, 8)}.${sys.domain}`;
}

/** Is `domain` the workspace's current PRIMARY domain? */
export async function isDomainPrimary(admin: AdminRow, domain: string): Promise<boolean> {
  try {
    const res = await callGoogleApi(admin.impersonationEmail, async ({ directory }) =>
      directory.domains.get({ customer: admin.customerId ?? "my_customer", domainName: domain }),
    );
    return res.data.isPrimary === true;
  } catch {
    return false;
  }
}

/**
 * Like isDomainPrimary, but an API failure is an error instead of "not primary", so a
 * cancel never guesses the path. A domain that no longer exists is not primary.
 */
export async function isDomainPrimaryStrict(admin: AdminRow, domain: string): Promise<boolean> {
  try {
    const res = await callGoogleApi(admin.impersonationEmail, async ({ directory }) =>
      directory.domains.get({ customer: admin.customerId ?? "my_customer", domainName: domain }),
    );
    return res.data.isPrimary === true;
  } catch (e) {
    if (googleStatus(e) === 404) return false;
    throw e;
  }
}

/**
 * Delete every user whose primary address is on `domain`, including users the client
 * created themselves, then strip our operator's aliases on that domain (renaming the
 * operator leaves its old address behind as an alias). Super-admins are demoted first
 * because Google refuses to delete them. The account the system acts through (our
 * operator, or on a recycled pool the client's admin while the client holds it) is
 * never touched.
 *
 * Google removes a domain only once nothing uses it, so this runs before every removal.
 * Groups on the domain are not covered: the delegation has no group scope.
 */
export async function purgeDomainUsers(
  admin: AdminRow,
  domain: string,
): Promise<{ deleted: string[]; errors: string[] }> {
  const imp = admin.impersonationEmail;
  const target = domain.trim().toLowerCase();
  const deleted: string[] = [];
  const errors: string[] = [];

  const users: { email: string; isAdmin: boolean }[] = [];
  try {
    let pageToken: string | undefined;
    do {
      const res = await callGoogleApi(imp, async ({ directory }) =>
        directory.users.list({ domain: target, maxResults: 500, pageToken }),
      );
      for (const u of res.data.users ?? []) {
        if (u.primaryEmail) users.push({ email: u.primaryEmail, isAdmin: u.isAdmin === true });
      }
      pageToken = res.data.nextPageToken ?? undefined;
    } while (pageToken);
  } catch (e) {
    const msg = (e as Error).message ?? "unknown error";
    // the domain is already gone from the workspace: nothing to purge
    if (googleStatus(e) !== 404 && !/domain.*(not found|does not exist)/i.test(msg)) {
      errors.push(`list users on ${target}: ${msg}`);
    }
  }

  for (const u of users) {
    if (isRunAsEmail(admin, u.email)) continue;
    try {
      if (u.isAdmin) {
        await callGoogleApi(imp, async ({ directory }) =>
          directory.users.makeAdmin({ userKey: u.email, requestBody: { status: false } }),
        );
      }
      await callGoogleApi(imp, async ({ directory }) => directory.users.delete({ userKey: u.email }));
      deleted.push(u.email);
    } catch (e) {
      if (googleStatus(e) !== 404) errors.push(`delete ${u.email}: ${(e as Error).message}`);
    }
  }

  try {
    const me = await callGoogleApi(imp, async ({ directory }) => directory.users.get({ userKey: imp }));
    for (const alias of me.data.aliases ?? []) {
      if (!alias.toLowerCase().endsWith(`@${target}`)) continue;
      try {
        await callGoogleApi(imp, async ({ directory }) =>
          directory.users.aliases.delete({ userKey: imp, alias }),
        );
      } catch (e) {
        if (googleStatus(e) !== 404) errors.push(`remove alias ${alias}: ${(e as Error).message}`);
      }
    }
  } catch (e) {
    errors.push(`read operator aliases: ${(e as Error).message}`);
  }

  if (deleted.length > 0) {
    await recordPoolEvent({
      adminAccountId: admin.id,
      eventType: "domain_users_purged",
      clientLabel: target,
      detail: `${deleted.length} user(s) on ${target} deleted.`,
    });
  }
  return { deleted, errors };
}

/**
 * Add the sub-domain to the workspace + publish a live verification TXT through the DNS
 * account that holds the System Domain's zone + prove ownership (idempotent). "no_dns"
 * means no DNS account is set up (Settings → DNS accounts), so the record can't be
 * published automatically; "no_zone" that none of them holds the zone.
 */
export async function ensureSubdomainAddedAndTxt(
  admin: AdminRow,
  sub: string,
): Promise<"ready" | "no_dns" | "no_zone"> {
  const cust = admin.customerId ?? "my_customer";
  await callGoogleApi(admin.impersonationEmail, async ({ directory }) =>
    directory.domains.insert({ customer: cust, requestBody: { domainName: sub } }),
  ).catch((e: unknown) => {
    const err = e as { code?: number; status?: number; httpStatus?: number; message?: string };
    const s = err.httpStatus ?? err.code ?? err.status;
    if (s !== 409 && !/exists/i.test(err.message ?? "")) {
      logger.warn({ err, sub }, "sub-domain insert failed");
    }
  });

  if (!(await isDnsConfigured())) return "no_dns";
  const token = await generateVerificationToken(admin.impersonationEmail, sub);
  // not ok = the system domain's zone is in none of our DNS accounts; without the
  // record the sub-domain never verifies, so stop here instead of waiting forever.
  const txt = await ensureGoogleVerificationTxt(sub, token);
  if (!txt.ok) return txt.reason === "not_configured" ? "no_dns" : "no_zone";
  await verifyDomain(admin.impersonationEmail, sub).catch(() => {});
  return "ready";
}

/**
 * Move the pool's operator super-admin (impersonationEmail) onto the sub-domain
 * so it survives the client-domain deletion — same account, new address, DWD
 * uninterrupted. Idempotent (no-op if already on the sub-domain). Only primary_swap
 * tasks stored before pool recycles existed run this: a pool recycle never renames the
 * client's admin, it creates a fresh admin of ours and deletes the client's
 * (poolRecycle.service.ts).
 */
export async function migrateOperatorAdmin(
  adminAccountId: string,
  sub: string,
): Promise<{ newImp: string; moved: boolean }> {
  const admin = await prisma.adminAccount.findUnique({ where: { id: adminAccountId } });
  if (!admin) throw new NotFoundError("Admin account");

  if (admin.impersonationEmail.endsWith(`@${sub}`)) {
    if (!admin.placeholderDomain) {
      await prisma.adminAccount.update({ where: { id: admin.id }, data: { placeholderDomain: sub } });
    }
    return { newImp: admin.impersonationEmail, moved: false };
  }

  const localPart = admin.impersonationEmail.split("@")[0];
  const newImp = `${localPart}@${sub}`;
  await callGoogleApi(admin.impersonationEmail, async ({ directory }) =>
    directory.users.update({ userKey: admin.impersonationEmail, requestBody: { primaryEmail: newImp } }),
  );
  await prisma.adminAccount.update({
    where: { id: admin.id },
    data: {
      impersonationEmail: newImp,
      consoleEmail: newImp,
      isPlaceholder: true,
      placeholderEmail: newImp,
      placeholderDomain: sub,
    },
  });
  await recordPoolEvent({
    adminAccountId,
    eventType: "impersonation_migrated",
    adminEmail: newImp,
    detail: `Operator super-admin moved to ${newImp}; sub-domain is now the permanent primary.`,
  });
  return { newImp, moved: true };
}
