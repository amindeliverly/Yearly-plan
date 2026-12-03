// Who "our" admin is in a pool, read from the stored pool record (GET /api/admins/:id) by
// the same rules as the backend (backend/src/modules/admins/poolOperator.ts). Pages use it
// only to choose their words and to hide actions the backend refuses; the backend stays
// the final word.
//
// LEGACY pool (no system sub-domain): our operator lives on a client domain and always
// holds a seat. An idle legacy pool may also hold a "Reset to available" placeholder admin.
// RECYCLED pool (placeholderDomain = its permanent system sub-domain): our operator lives
// on the sub-domain while the pool is idle or a client is being placed; once a client holds
// the pool, the system works through the client's admin and our operator is removed.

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

function isRunAsEmail(pool: PoolIdentity, email: string): boolean {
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
