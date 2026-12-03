// ─────────────────────────────────────────────────────────────────────────────
// Who "our" admin is inside a pool, shared by licensing, audit, adopt, reconcile,
// placement and cancellation.
//
// The system acts in a workspace through one super-admin (impersonationEmail, via
// domain-wide delegation); browser sign-in uses consoleEmail when set. That account is
// never deleted while the pool runs through it (isRunAsEmail), whoever it belongs to.
//
// A pool is one Google Workspace of one of two types (poolTypeOf):
//
// CLIENT pool, "Client A's workspace" (no system sub-domain): bought on the client's own
// domain, which is the workspace primary. The stored admin (impersonationEmail) is the
// CLIENT's admin, whose access the system works through: it is one of the client's paid
// users, so it counts as a used seat and a client user, and it is recorded with the
// client's users (rule 9). Our only account there is a legacy "Reset to available"
// placeholder admin (placeholderEmail), on an idle pool that has one.
//   - added through the console or the API (addedAs "client"): cancelling its client
//     recycles it (a pool_recycle migration task) into a pool of ours
//   - a LEGACY pool (addedAs null: added before pool types existed): its data stays as it
//     is. The system never recycles it (the cancel of its primary domain is refused),
//     never resets, imports or cleans it up by itself (staff tools such as Save live data
//     still do what staff ask), and it never takes a new client. What staff see follows
//     the same rule; what the license sync and the audit store keeps the split from
//     before it, the admin the system works through stored as ours (storedAsOurs).
//
// OURS, a RECYCLED pool (placeholderDomain = its permanent system sub-domain, the
// workspace primary): our only account is our operator on that sub-domain.
//   - idle, or a client being placed: our operator (on the sub-domain) is in charge
//   - a client holds the pool: the system works through the client's super-admin,
//     our operator is deleted and its address is kept in placeholderEmail, so it
//     can be brought back when the client is cancelled
// Any other account on the sub-domain is the client's: the sub-domain is the
// workspace primary, so the Admin console offers it when the client adds a user.
// ─────────────────────────────────────────────────────────────────────────────

/** The admin fields that decide who "our" accounts are. */
export interface PoolIdentity {
  impersonationEmail: string;
  consoleEmail?: string | null;
  isPlaceholder?: boolean | null;
  placeholderEmail?: string | null;
  placeholderDomain?: string | null;
  /** purchased seats: an idle recycled pool sells our operator's seat only with 2 or more */
  totalLicenses?: number | null;
  /**
   * Recycled pool: the Google id of our operator (an account at its address is ours only
   * with this id, when both are known). Left out, the address alone decides.
   */
  operatorGoogleId?: string | null;
  /**
   * Recycled pool a client holds: true while a hand-over still has to delete our operator.
   * false: our operator is deleted, so no account at its old address is ours. Left out,
   * the address alone decides.
   */
  operatorRemovalPending?: boolean | null;
  /**
   * The pool type the pool was added as ("ours" | "client"); null or left out for a pool
   * added before pool types existed (a legacy pool, see isLegacyPool).
   */
  addedAs?: string | null;
}

/** An account as Google lists it: its primary address and, when read, its Google id. */
export interface ListedAccount {
  email: string | null | undefined;
  id?: string | null;
}

/**
 * The fewest seats a recycled pool needs to take a client: the client's admin is created
 * on a seat of its own, and only once the system works through it is our operator
 * removed, freeing the seat our operator held.
 */
export const MIN_RECYCLED_POOL_SEATS = 2;

const norm = (s: string) => s.trim().toLowerCase();

/** True when `email`'s domain is exactly `domain`. */
export function isOnDomain(email: string | null | undefined, domain: string | null | undefined): boolean {
  if (!email || !domain) return false;
  return norm(email).endsWith(`@${norm(domain)}`);
}

/**
 * True when `email` is the account the system acts through (impersonationEmail) or
 * signs in with (consoleEmail). Such an account is never deleted while it is so.
 */
export function isRunAsEmail(admin: PoolIdentity, email: string | null | undefined): boolean {
  if (!email) return false;
  const e = norm(email);
  return [admin.impersonationEmail, admin.consoleEmail].some((x) => !!x && norm(x) === e);
}

/** A legacy "Reset to available" placeholder admin: a separate account of ours on an idle pool. */
export function legacyPlaceholderEmail(admin: PoolIdentity): string | null {
  if (!admin.isPlaceholder || !admin.placeholderEmail) return null;
  return isRunAsEmail(admin, admin.placeholderEmail) ? null : admin.placeholderEmail;
}

/**
 * The permanent system sub-domain of a recycled pool, or null for a client pool.
 * A legacy placeholder pool also stores a placeholderDomain (the placeholder's), but
 * the system never ran through an account on it, so it is not recycled. A client pool
 * being recycled gets its sub-domain only when the system switches to our admin on it.
 */
export function recycledSubdomain(admin: PoolIdentity): string | null {
  const sub = admin.placeholderDomain ? norm(admin.placeholderDomain) : "";
  if (!sub || legacyPlaceholderEmail(admin)) return null;
  // our operator in charge (idle, or a client being placed)
  if (isOnDomain(admin.impersonationEmail, sub)) return sub;
  // a client's admin in charge: our operator's address is kept for the hand-back
  if (isOnDomain(admin.placeholderEmail, sub)) return sub;
  return null;
}

export function isRecycledPool(admin: PoolIdentity): boolean {
  return recycledSubdomain(admin) !== null;
}

/** Whose workspace a pool is: "ours" (a recycled pool, on our own sub-domain) or "client". */
export type PoolType = "ours" | "client";

export function poolTypeOf(admin: PoolIdentity): PoolType {
  return isRecycledPool(admin) ? "ours" : "client";
}

/**
 * A pool added before pool types existed (addedAs not set) that has no system
 * sub-domain: its data stays as it is. The system never recycles it (a cancel of its
 * primary domain is refused), never resets, imports or cleans it up by itself, and never
 * offers it to a new domain. What staff see follows the same rules as any client pool;
 * its stored counts keep the split from before rule 9 (storedAsOurs).
 */
export function isLegacyPool(admin: PoolIdentity): boolean {
  return !isRecycledPool(admin) && admin.addedAs !== "client" && admin.addedAs !== "ours";
}

/** A recycled pool whose own operator (on the sub-domain) is in charge. */
export function operatorOnSubdomain(admin: PoolIdentity): boolean {
  const sub = recycledSubdomain(admin);
  return sub !== null && isOnDomain(admin.impersonationEmail, sub);
}

/** A recycled pool held by a client: the system works through the client's admin. */
export function runsAsClientAdmin(admin: PoolIdentity): boolean {
  const sub = recycledSubdomain(admin);
  return sub !== null && !isOnDomain(admin.impersonationEmail, sub);
}

/** Our operator's address on a recycled pool (in charge or kept for the hand-back), else null. */
export function ourOperatorEmail(admin: PoolIdentity): string | null {
  const sub = recycledSubdomain(admin);
  if (!sub) return null;
  if (isOnDomain(admin.impersonationEmail, sub)) return norm(admin.impersonationEmail);
  return admin.placeholderEmail ? norm(admin.placeholderEmail) : null;
}

/**
 * True for accounts that belong to us rather than to a client, for counting and
 * recording (a client user is every account that is not ours). Recycled pool: our
 * operator only (in charge, or its address kept for the hand-back); every other account,
 * on the sub-domain or not, is the client's, the client's admin the system runs through
 * included. An account at our operator's address is ours only:
 *   - while a client holds the pool, as long as a hand-over still has to delete our
 *     operator (operatorRemovalPending): once it is deleted, an account at its old address
 *     is one the client made there (the sub-domain is the workspace primary);
 *   - when both Google ids are known (`googleId`, operatorGoogleId), with that very id.
 * Client pool (legacy ones included): only a legacy "Reset to available" placeholder
 * admin. The stored admin the system runs through is the client's admin, one of its
 * paid users (rule 9): never "ours" here. That account is still never deleted while the
 * pool runs through it (isRunAsEmail), which is a different question.
 */
export function isOurAccount(admin: PoolIdentity, email: string | null | undefined, googleId?: string | null): boolean {
  if (!email) return false;
  if (recycledSubdomain(admin)) {
    const operator = ourOperatorEmail(admin);
    if (!operator || operator !== norm(email)) return false;
    if (runsAsClientAdmin(admin) && admin.operatorRemovalPending === false) return false;
    if (googleId && admin.operatorGoogleId) return googleId === admin.operatorGoogleId;
    return true;
  }
  const legacy = legacyPlaceholderEmail(admin);
  return !!legacy && norm(legacy) === norm(email);
}

/**
 * Whose an account is as the license sync and the audit STORE it (workspaceUserCount,
 * workspaceAdminCount, the audit list's isOperator): isOurAccount, except on a legacy
 * pool, whose stored data stays as it was before rule 9 (rule 8: old pools' data is not
 * changed): there the account the system works through is still stored as ours. What
 * staff see follows rule 9 on every pool all the same (the seat count, getAdminUsage,
 * listAdmins, the live users tab, getPoolWorkspace). `admin` must carry addedAs (a full
 * pool row): without it every client pool reads as a legacy one.
 */
export function storedAsOurs(admin: PoolIdentity, email: string | null | undefined, googleId?: string | null): boolean {
  if (isOurAccount(admin, email, googleId)) return true;
  return isLegacyPool(admin) && isRunAsEmail(admin, email);
}

/**
 * Our operator a hand-over deleted, still in Google's list of accounts (the list can lag
 * a delete by a moment): while a client holds a recycled pool and the removal is done
 * (no removal pending), an entry with our operator's Google id is no account any more.
 * Such an entry is left out of every count.
 */
export function isDeletedOperatorEntry(admin: PoolIdentity, googleId: string | null | undefined): boolean {
  return (
    !!googleId &&
    !!admin.operatorGoogleId &&
    googleId === admin.operatorGoogleId &&
    admin.operatorRemovalPending === false &&
    runsAsClientAdmin(admin)
  );
}

/**
 * An idle recycled pool: our operator runs it, it is back in the available pool
 * (isPlaceholder), no order domain of any client is live on it (not cancelled, not
 * removed), and Google holds no account besides ours. The flag alone is not enough: a
 * primary swap sets it while the client's other domain stays, an order placed on an
 * idle pool keeps it until the placement starts, and a client set up outside the
 * system (or a stray account) leaves it set.
 *   otherAccounts    — accounts in Google that are not ours (see isOurAccount)
 *   liveOrderDomains — order domains on the pool that are not cancelled or removed
 */
export function isIdleRecycledPool(
  admin: PoolIdentity,
  facts: { otherAccounts: number; liveOrderDomains: number },
): boolean {
  return (
    operatorOnSubdomain(admin) &&
    admin.isPlaceholder === true &&
    facts.liveOrderDomains === 0 &&
    facts.otherAccounts === 0
  );
}

/**
 * True when the account counts as a used seat. Recycled pool: every account, except
 * our operator while the pool is idle (see isIdleRecycledPool) and has 2 or more seats:
 * it is deleted when the next client is handed the pool, so its seat is for sale. On a
 * 1-seat pool it never is (the client's admin needs a seat of its own before our
 * operator may be removed), and while a client is placed, holds the pool or is being
 * cancelled, our operator in the workspace really holds a seat. Client pool: every
 * account but a legacy placeholder admin (the client's admin the system runs through
 * holds a seat like any other client user).
 *
 * `idle`: whether the pool is idle, from isIdleRecycledPool; left out, the isPlaceholder
 * flag alone decides.
 */
export function takesSoldSeat(
  admin: PoolIdentity,
  email: string | null | undefined,
  idle?: boolean,
  googleId?: string | null,
): boolean {
  if (!email) return true;
  if (recycledSubdomain(admin)) {
    if (isOurAccount(admin, email, googleId)) {
      const forSale =
        (idle ?? admin.isPlaceholder === true) &&
        (admin.totalLicenses ?? MIN_RECYCLED_POOL_SEATS) >= MIN_RECYCLED_POOL_SEATS;
      return !forSale;
    }
    return true;
  }
  const legacy = legacyPlaceholderEmail(admin);
  return !(legacy && norm(legacy) === norm(email));
}

/**
 * The seats a workspace's accounts use, counted one way for the license sync, the live
 * users tab and the usage numbers (see takesSoldSeat). `listed` are the accounts Google
 * lists (an address, or an address with its Google id); our operator a hand-over deleted
 * a moment ago that Google still lists is left out (isDeletedOperatorEntry).
 *   accounts         — every account in Google, ours included
 *   used             — seats in use
 *   otherUsers       — the client's users: every account that is not ours
 *   storedOtherUsers — the same as the license sync stores it (storedAsOurs: on a legacy
 *                      pool the account the system works through is left out, as before)
 *   idle             — an idle recycled pool (our operator's seat may be for sale)
 */
export function countSeats(
  admin: PoolIdentity,
  listed: Array<string | null | undefined | ListedAccount>,
  liveOrderDomains: number,
): { accounts: number; used: number; otherUsers: number; storedOtherUsers: number; idle: boolean } {
  const all = listed
    .map((a): ListedAccount => (a !== null && typeof a === "object" ? a : { email: a }))
    .filter((a) => !isDeletedOperatorEntry(admin, a.id));
  const otherUsers = all.filter((a) => !isOurAccount(admin, a.email, a.id)).length;
  const storedOtherUsers = all.filter((a) => !storedAsOurs(admin, a.email, a.id)).length;
  const idle = isIdleRecycledPool(admin, { otherAccounts: otherUsers, liveOrderDomains });
  const used = all.filter((a) => takesSoldSeat(admin, a.email, idle, a.id)).length;
  return { accounts: all.length, used, otherUsers, storedOtherUsers, idle };
}

/**
 * Whether the system can act in a pool's workspace through its stored admin.
 *   ok            — the admin works (token issued, admin APIs answer)
 *   admin_missing — Google does not know the admin any more (deleted, renamed, workspace gone)
 *   dwd_missing   — the workspace has not granted our service account the scopes (DWD)
 *   not_admin     — the account exists but has no admin rights
 *   suspended     — the account or workspace is suspended
 *   error         — anything else (network, quota); try again
 */
export type AccessStatus = "ok" | "admin_missing" | "dwd_missing" | "not_admin" | "suspended" | "error";

export const ACCESS_PROBLEMS: AccessStatus[] = ["admin_missing", "dwd_missing", "not_admin", "suspended"];

/**
 * A license sync or an audit read the pool through an account it no longer runs through
 * (a hand-over or a hand-back switched it meanwhile), read it again, and the account
 * changed once more: nothing was saved.
 */
export const POOL_CHANGED_HANDS =
  "The account the system works through in this pool changed while Google was being read (the pool was handed to the client's admin, or a cancel brought our admin back), so nothing was saved. Run it again.";

/**
 * Sort a Google auth/API failure into an AccessStatus.
 *
 * Only failures that are about this pool's admin become a per-pool problem. Failures
 * that would hit every pool at once (a rotated or revoked service-account key, server
 * clock drift, rate limits) stay "error", so the sweep keeps retrying instead of
 * writing off the whole fleet.
 */
export function classifyAccessError(err: unknown): { status: AccessStatus; message: string } {
  const message = ((err as Error)?.message ?? String(err)).slice(0, 500);
  if (/invalid_grant/i.test(message)) {
    if (/invalid email or user id|not a valid email/i.test(message)) return { status: "admin_missing", message };
    if (/suspended/i.test(message)) return { status: "suspended", message };
    return { status: "error", message };
  }
  if (/unauthorized_client|not authorized for any of the scopes/i.test(message)) {
    return { status: "dwd_missing", message };
  }
  const details = (err as { details?: unknown })?.details;
  const reasons = Array.isArray(details) ? details.map((d) => String((d as { reason?: unknown })?.reason ?? "")) : [];
  if (/rate ?limit|quota/i.test(message) || reasons.some((r) => /rate|quota/i.test(r))) {
    return { status: "error", message };
  }
  if (googleStatus(err) === 403 || /not authorized to access this resource/i.test(message)) {
    return { status: "not_admin", message };
  }
  return { status: "error", message };
}

/**
 * HTTP status of a Google API error. callGoogleApi wraps errors in GoogleApiError,
 * whose `code` is the string "GOOGLE_API_ERROR" and whose real status is `httpStatus`.
 */
export function googleStatus(err: unknown): number | undefined {
  const e = err as { httpStatus?: unknown; code?: unknown; status?: unknown } | null;
  for (const v of [e?.httpStatus, e?.code, e?.status]) {
    if (typeof v === "number") return v;
  }
  return undefined;
}
