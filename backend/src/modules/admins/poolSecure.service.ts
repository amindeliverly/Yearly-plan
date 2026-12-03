import type { AdminAccount } from "@prisma/client";
import { prisma } from "../../lib/database.js";
import { callGoogleApi } from "../../lib/googleApiClient.js";
import { generateTemporaryPassword } from "../../lib/passwords.js";
import { recordPoolEvent } from "./poolEvent.service.js";
import { listWorkspaceAccounts } from "./poolHandover.service.js";
import { googleStatus, isRunAsEmail, operatorOnSubdomain } from "./poolOperator.js";

// ─────────────────────────────────────────────────────────────────────────────
// Keeping a cancelled client out of a recycled pool (see poolHandover.service.ts).
//
// While a client holds a pool, its super admins can do anything to any account in
// the workspace, our operator included, as soon as the hand-back creates it again.
//   1. As soon as our operator runs the pool again, before anything is deleted, the
//      cancelled client's super admins are made regular users, acting as our
//      operator. This holds even when deleting them has to wait for staff (the client
//      made its domain the primary, say).
//   2. Before the pool is offered to the next client, no account but our operator
//      keeps super admin rights, and our operator gets a new password only the system
//      knows, with any recovery email or phone cleared.
// Both act only through our operator and change nothing for a client that keeps
// other domains on the pool.
//
// Step 2 changes our operator's own password, acting as itself. Should Google refuse
// that, the password is still known only to the system when it was set, acting as
// another account, at a moment after which no other account kept super admin rights:
//   - the hand-back's switch sets it acting as the client's admin (or a way-in), and
//     right after, step 1 makes every other super admin a regular user (the client
//     keeps nothing here): journaled as operator_password_set
//   - staff saving a new password for our operator in Edit pool: journaled the same way
// Any later journal entry that shows another account with super admin rights beside our
// operator (COEXISTENCE_EVENTS) ends that.
// ─────────────────────────────────────────────────────────────────────────────

const norm = (s: string) => s.trim().toLowerCase();
const errMessage = (e: unknown) => (e as Error)?.message ?? String(e);
const domainOf = (email: string) => norm(email.split("@")[1] ?? "");

/** Journal entry: our operator's password is known only to the system (see the header). */
export const OPERATOR_PASSWORD_SET = "operator_password_set";

/**
 * Journal entries after which another account had (or may have had) super admin rights
 * beside our operator, so it could have changed our operator's password: a client's
 * admin made super admin, a hand-over or a hand-back, a reverted hand-over, a way-in
 * account used, or super admins the system found and made regular users.
 */
const COEXISTENCE_EVENTS = [
  "admin_granted",
  "operator_handed_over",
  "operator_restored",
  "operator_created",
  "handover_reverted",
  "way_in_used",
  "client_admins_demoted",
];

/** Domains of the pool being cancelled (not removed yet), and `own`. */
async function cancellingDomains(poolId: string, own: string | null): Promise<Set<string>> {
  const rows = await prisma.orderDomain.findMany({
    where: { adminAccountId: poolId, removedAt: null, status: "cancelling" },
    select: { domain: true },
  });
  return new Set([...rows.map((d) => norm(d.domain)), ...(own ? [norm(own)] : [])]);
}

/** Domains a client keeps on the pool: not cancelled, not being cancelled, not removed. */
async function keptDomains(poolId: string, going: Set<string>): Promise<string[]> {
  const [orderDomains, clientDomains] = await Promise.all([
    prisma.orderDomain.findMany({
      where: { adminAccountId: poolId, removedAt: null, status: { notIn: ["cancelled", "cancelling"] } },
      select: { domain: true },
    }),
    prisma.clientDomain.findMany({ where: { adminAccountId: poolId, removedAt: null }, select: { domain: true } }),
  ]);
  return [...new Set([...orderDomains, ...clientDomains].map((d) => norm(d.domain)))].filter((d) => !going.has(d));
}

/**
 * Step 1 above, for the hand-back of `cancelledDomain`: take super admin rights from
 * the super admins on the domains being cancelled, acting as our operator; when the
 * client keeps no other domain on the pool (`everyone`), from every super admin but our
 * operator (the sub-domain and domains the client added by hand included). Idempotent.
 * Throws when the workspace's accounts can't be read; `errors` lists accounts Google
 * refused.
 */
export async function demoteCancelledClientAdmins(
  pool: AdminAccount,
  cancelledDomain: string | null,
): Promise<{ demoted: string[]; errors: string[]; everyone: boolean }> {
  if (!operatorOnSubdomain(pool)) return { demoted: [], errors: [], everyone: false };
  const operator = norm(pool.impersonationEmail);
  const going = await cancellingDomains(pool.id, cancelledDomain);
  const everyone = (await keptDomains(pool.id, going)).length === 0;
  const accounts = await listWorkspaceAccounts(operator, pool.customerId);
  const demoted: string[] = [];
  const errors: string[] = [];
  for (const [email, account] of accounts) {
    if (!account.isAdmin || isRunAsEmail(pool, email)) continue;
    if (!everyone && !going.has(domainOf(email))) continue;
    try {
      await callGoogleApi(operator, ({ directory }) =>
        directory.users.makeAdmin({ userKey: email, requestBody: { status: false } }),
      );
      demoted.push(email);
    } catch (e) {
      if (googleStatus(e) !== 404) errors.push(`${email}: ${errMessage(e)}`);
    }
  }
  if (demoted.length > 0) {
    await recordPoolEvent({
      adminAccountId: pool.id,
      eventType: "client_admins_demoted",
      clientLabel: cancelledDomain,
      adminEmail: operator,
      detail: `Our admin ${operator} runs the pool again, so these super admins of the cancelled client were made regular users before anything is deleted: ${demoted.join(", ")}. They can no longer change our admin while the cancel finishes.`.slice(0, 1000),
    });
  }
  return { demoted, errors, everyone };
}

/**
 * After step 1 made every other super admin a regular user (`everyone`, no errors) in a
 * hand-back or a pool recycle: the password the switch gave our operator moments before,
 * acting as the client's admin, is known only to the system. Journaled once per
 * hand-back or recycle (operator_password_set), unless another account got super admin
 * rights between the switch and now (then the password proves nothing).
 */
export async function noteRestoredPasswordTrusted(pool: AdminAccount): Promise<void> {
  if (!operatorOnSubdomain(pool)) return;
  const operator = norm(pool.impersonationEmail);
  const restored = await prisma.adminPoolEvent.findFirst({
    where: { adminAccountId: pool.id, eventType: { in: ["operator_restored", "operator_created"] } },
    orderBy: { createdAt: "desc" },
    select: { createdAt: true, adminEmail: true },
  });
  if (!restored || norm(restored.adminEmail ?? "") !== operator) return;
  const since = await prisma.adminPoolEvent.findFirst({
    where: {
      adminAccountId: pool.id,
      createdAt: { gt: restored.createdAt },
      eventType: { in: [OPERATOR_PASSWORD_SET, ...COEXISTENCE_EVENTS.filter((t) => t !== "client_admins_demoted")] },
    },
    select: { id: true },
  });
  if (since) return;
  await recordPoolEvent({
    adminAccountId: pool.id,
    eventType: OPERATOR_PASSWORD_SET,
    adminEmail: operator,
    detail: `When our admin ${operator} took over the pool (brought back by a cancel, or created by a recycle), the system gave it a new password acting as another super admin; right after, every other super admin was made a regular user (the client keeps no other domain here), so only the system knows that password.`,
  });
}

/**
 * Staff saved a new password for our operator in Edit pool (they set it in Google):
 * from now on only the system and staff know it (operator_password_set). For a recycled
 * pool our operator runs; nothing otherwise.
 */
export async function noteStaffSetOperatorPassword(pool: AdminAccount, staffEmail: string | null | undefined): Promise<void> {
  if (!operatorOnSubdomain(pool)) return;
  const operator = norm(pool.impersonationEmail);
  await recordPoolEvent({
    adminAccountId: pool.id,
    eventType: OPERATOR_PASSWORD_SET,
    adminEmail: operator,
    detail: `${staffEmail ? `Staff (${staffEmail})` : "Staff"} saved a new password for our admin ${operator} in Edit pool.`,
  });
}

/**
 * Whether our operator's stored password is known only to the system: the newest
 * operator_password_set for it, with no journal entry since that shows another account
 * with super admin rights beside it (COEXISTENCE_EVENTS).
 */
async function passwordKnownOnlyToUs(pool: AdminAccount): Promise<boolean> {
  const operator = norm(pool.impersonationEmail);
  const marker = await prisma.adminPoolEvent.findFirst({
    where: { adminAccountId: pool.id, eventType: OPERATOR_PASSWORD_SET, adminEmail: { equals: operator, mode: "insensitive" } },
    orderBy: { createdAt: "desc" },
    select: { createdAt: true },
  });
  if (!marker) return false;
  const later = await prisma.adminPoolEvent.findFirst({
    where: { adminAccountId: pool.id, eventType: { in: COEXISTENCE_EVENTS }, createdAt: { gt: marker.createdAt } },
    select: { id: true },
  });
  return later === null;
}

export type SecureResult =
  | { ok: true; demoted: string[] }
  | {
      ok: false;
      /** what failed, in words */
      error: string;
      /** what staff can do about it */
      remedy: string;
    };

/**
 * Step 2 above, for a recycled pool our operator runs, right before it is marked
 * available. Acting as our operator: every other super admin is made a regular user,
 * then our operator gets a new password (saved once Google has it) and its recovery
 * email and phone are cleared. Should Google refuse that change (an admin changing its
 * own details), the pool is still secured when its stored password is known only to the
 * system (see the header) and it has no recovery email or phone. Safe to repeat.
 */
export async function secureIdleOperator(pool: AdminAccount): Promise<SecureResult> {
  const operator = norm(pool.impersonationEmail);
  const retry =
    "The system tries again by itself every few minutes; to try now, press Finish cancel on the cancelled domain (its order's page), or press Retry on its cancel task (Migrations) when it has one. " +
    `If this keeps failing, in this workspace's Google Admin console make sure our admin ${operator} is the only super admin.`;
  const fail = (what: string, e: unknown): SecureResult => ({ ok: false, error: `${what}: ${errMessage(e)}`, remedy: retry });

  let accounts: Map<string, { isAdmin: boolean }>;
  try {
    accounts = await listWorkspaceAccounts(operator, pool.customerId);
  } catch (e) {
    return fail(`the workspace's accounts could not be read through our admin ${operator}`, e);
  }
  const demoted: string[] = [];
  for (const [email, account] of accounts) {
    if (!account.isAdmin || email === operator || isRunAsEmail(pool, email)) continue;
    try {
      await callGoogleApi(operator, ({ directory }) =>
        directory.users.makeAdmin({ userKey: email, requestBody: { status: false } }),
      );
    } catch (e) {
      if (googleStatus(e) === 404) continue; // gone already (Google's list can lag a delete)
      return fail(`Google refused to take super admin rights from ${email}`, e);
    }
    demoted.push(email);
  }
  if (demoted.length > 0) {
    // Written before anything else (not best effort): such an account could have changed
    // our admin's password, so an earlier operator_password_set proves nothing any more.
    try {
      await prisma.adminPoolEvent.create({
        data: {
          adminAccountId: pool.id,
          eventType: "client_admins_demoted",
          adminEmail: operator,
          detail: `Before the pool goes back to available, these accounts still had super admin rights and were made regular users, acting as our admin ${operator}: ${demoted.join(", ")}.`.slice(0, 1000),
        },
      });
    } catch (e) {
      return fail("the system could not record that it made other super admins regular users", e);
    }
  }

  let recovery: { email: boolean; phone: boolean };
  try {
    const me = await callGoogleApi(operator, ({ directory }) =>
      directory.users.get({ userKey: operator, fields: "recoveryEmail,recoveryPhone" }),
    );
    recovery = { email: !!me.data.recoveryEmail, phone: !!me.data.recoveryPhone };
  } catch (e) {
    return fail(`our admin ${operator} could not be read`, e);
  }
  const others =
    demoted.length > 0
      ? ` These accounts kept super admin rights and were made regular users: ${demoted.join(", ")}.`
      : " No other account has super admin rights.";
  const password = generateTemporaryPassword();
  try {
    await callGoogleApi(operator, ({ directory }) =>
      directory.users.update({
        userKey: operator,
        requestBody: {
          password,
          changePasswordAtNextLogin: false,
          ...(recovery.email ? { recoveryEmail: "" } : {}),
          ...(recovery.phone ? { recoveryPhone: "" } : {}),
        },
      }),
    );
  } catch (e) {
    const what = recovery.email || recovery.phone ? "a new password and clearing its recovery email/phone" : "a new password";
    const status = googleStatus(e);
    // no answer, a rate limit or a Google error: tried again (the pool waits meanwhile)
    if (status === undefined || status === 429 || status >= 500) return fail(`Google did not take ${what} for our admin ${operator}`, e);
    // Google refused it: an admin changing its own details may not be allowed
    const refused = `Google refused ${what} for our admin ${operator}, which it sets acting as itself (${errMessage(e)})`;
    const known = await passwordKnownOnlyToUs(pool);
    if (known && !recovery.email && !recovery.phone) {
      await recordPoolEvent({
        adminAccountId: pool.id,
        eventType: "operator_secured",
        adminEmail: operator,
        detail: `Before the pool goes back to available: ${refused}. Its password stays the one only the system knows (see "Our admin's password set" in this history: no other account has had super admin rights since), and it has no recovery email or phone.${others}`.slice(0, 1000),
      });
      return { ok: true, demoted };
    }
    const why = [
      ...(recovery.email || recovery.phone ? ["it has a recovery email or phone the system did not set"] : []),
      ...(known ? [] : ["other accounts had super admin rights beside it since its password was last set, so the system can't vouch that only it knows that password"]),
    ].join(", and ");
    return {
      ok: false,
      error: `${refused}; ${why}`,
      remedy:
        "To try again, press Finish cancel on the cancelled domain (its order's page), or press Retry on its cancel task (Migrations) when it has one. If Google keeps refusing, finish by hand: " +
        `sign in at admin.google.com as ${operator} with its stored password (reveal it on the pool's page); if that works, change the password in that Google Account ` +
        "(myaccount.google.com > Security > Password) and remove any recovery email or phone there, save the new password in Edit pool, then press Finish cancel again. " +
        "If that password does not work, the cancelled client changed it: recover the account with Google Workspace support before this pool takes a new client.",
    };
  }
  const consoleIsOperator = !pool.consoleEmail || norm(pool.consoleEmail) === operator;
  await prisma.adminAccount.update({
    where: { id: pool.id },
    data: { password, ...(consoleIsOperator ? { consolePassword: null } : {}) },
  });

  const cleared = recovery.email || recovery.phone ? ", and its recovery email/phone were cleared" : "";
  await recordPoolEvent({
    adminAccountId: pool.id,
    eventType: "operator_secured",
    adminEmail: operator,
    detail: `Before the pool goes back to available, our admin ${operator} got a new password only the system knows${cleared}.${others}`.slice(0, 1000),
  });
  return { ok: true, demoted };
}
