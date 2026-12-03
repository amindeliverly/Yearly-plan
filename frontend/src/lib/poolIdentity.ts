// Who "our" admin is in a pool, read from the stored pool record (GET /api/admins/:id) by
// the same rules as the backend (backend/src/modules/admins/poolOperator.ts). Pages use it
// only to choose their words and to hide actions the backend refuses; the backend stays
// the final word.
//
// A pool is one Google Workspace, of one of two types (PoolType):
//
// CLIENT pool, "Client A's workspace" (no system sub-domain; every pool from before
// recycling is one): the workspace was bought on the client's own domain, its primary.
// The stored admin (impersonationEmail) is the CLIENT's admin, whose access the system
// works through. It is not ours: it is one of the client's users, counted as a client user
// on a client seat, and no account of ours holds a seat there. An older API counted it
// apart, as if it were ours (isOperator, isOurAdmin, "users besides our admin" and
// ourAdminSeat); pages name it the client's admin and fold its seat back into the client
// users (seatSplit). An idle older pool may also hold a "Reset to available" placeholder
// admin, which is ours.
//
// OURS, a RECYCLED pool (placeholderDomain = its permanent system sub-domain, the workspace
// primary): our operator lives on the sub-domain while the pool is idle or a client is
// being placed; once a client holds the pool, the system works through the client's admin
// and our operator is removed. While the pool is idle, our operator's seat counts as free:
// it is freed when the next client comes.

import type { PoolType } from "../api/types";

export interface PoolIdentity {
  impersonationEmail: string;
  consoleEmail?: string | null;
  isPlaceholder?: boolean | null;
  placeholderEmail?: string | null;
  placeholderDomain?: string | null;
}

const norm = (s: string) => s.trim().toLowerCase();

function isOnDomain(email: string | null | undefined, domain: string | null | undefined): boolean {
  if (!email || !domain) return false;
  return norm(email).endsWith(`@${norm(domain)}`);
}

/** The account the system acts through (impersonationEmail) or signs in with (consoleEmail). */
export function isRunAsEmail(pool: PoolIdentity, email: string): boolean {
  const e = norm(email);
  return [pool.impersonationEmail, pool.consoleEmail].some((x) => !!x && norm(x) === e);
}

/** A legacy "Reset to available" placeholder: a separate admin of ours on an idle pool. */
function legacyPlaceholderEmail(pool: PoolIdentity): string | null {
  if (!pool.isPlaceholder || !pool.placeholderEmail) return null;
  return isRunAsEmail(pool, pool.placeholderEmail) ? null : pool.placeholderEmail;
}

/** The permanent system sub-domain of a recycled pool, or null for a legacy pool. */
export function recycledSubdomain(pool: PoolIdentity): string | null {
  const sub = pool.placeholderDomain ? norm(pool.placeholderDomain) : "";
  if (!sub || legacyPlaceholderEmail(pool)) return null;
  if (isOnDomain(pool.impersonationEmail, sub)) return sub;
  if (isOnDomain(pool.placeholderEmail, sub)) return sub;
  return null;
}

export function isRecycledPool(pool: PoolIdentity): boolean {
  return recycledSubdomain(pool) !== null;
}

/** A recycled pool whose own operator (on the sub-domain) is in charge: idle, or a client being placed. */
export function operatorOnSubdomain(pool: PoolIdentity): boolean {
  const sub = recycledSubdomain(pool);
  return sub !== null && isOnDomain(pool.impersonationEmail, sub);
}

/**
 * An idle recycled pool: our operator's seat is counted as free (for sale), because our
 * operator is removed when the next client is handed the pool. Google still counts that
 * seat: automatic licensing gives every account one.
 */
export function operatorSeatForSale(pool: PoolIdentity): boolean {
  return operatorOnSubdomain(pool) && pool.isPlaceholder === true;
}

/**
 * Whose workspace a pool is: the API's own answer (poolType) when it sends one, else read
 * from the record like the backend does (a pool with its system sub-domain is ours).
 */
export function poolTypeOf(pool: PoolIdentity & { poolType?: PoolType | null }): PoolType {
  if (pool.poolType === "ours" || pool.poolType === "client") return pool.poolType;
  return isRecycledPool(pool) ? "ours" : "client";
}

/**
 * A pool's client users and our admin's seat, the way pages show them, from the counts the
 * API gives: `clientUsers` (users in Google that are not ours) and `ourSeat` (our admin's
 * seat among the used ones, 0 or 1). In a client's own workspace no account is ours: every
 * user is the client's, its admin included, so our seat is 0, and an older API's seat of
 * "our admin" (the client's admin, counted apart) is folded back into the client users.
 * Our pools keep the API's split.
 */
export function seatSplit(
  clientUsers: number | null | undefined,
  ourSeat: number | null | undefined,
  poolType: PoolType | null | undefined,
): { clients: number | null; ours: 0 | 1 | null } {
  const ours: 0 | 1 | null = ourSeat == null ? null : ourSeat >= 1 ? 1 : 0;
  if (poolType !== "client") return { clients: clientUsers ?? null, ours };
  return { clients: clientUsers == null ? null : clientUsers + (ours ?? 0), ours: 0 };
}

/** Short names of the pool types, as the pool pages and the Add pool form use them. */
export const POOL_TYPE_LABEL: Record<PoolType, string> = {
  ours: "Our pool",
  client: "Client A's workspace",
};

/** One line on what each pool type means, for a hover. */
export const POOL_TYPE_HINT: Record<PoolType, string> = {
  ours: "On our own sub-domain, the workspace primary. While no client holds it, only our admin is in it and it is offered to new clients; while a client holds it, the client's admin runs it.",
  client:
    "Bought on the client's own domain, its primary. Its admin is the client's: one of the client's users, whom the system works through. New clients are not placed here; when this client cancels, the pool is recycled onto our sub-domain.",
};
