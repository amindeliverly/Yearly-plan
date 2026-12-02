// ─────────────────────────────────────────────────────────────────────────────
// Who "our" admin is inside a pool, shared by licensing, rotation and cancellation.
//
// Every pool has one operator admin: the super-admin the system impersonates through
// domain-wide delegation (impersonationEmail), also used for browser sign-in
// (consoleEmail). It is never deleted. After a pool's first recycle it lives on the
// pool's permanent system sub-domain (placeholderDomain); from then on it never holds
// a sold seat, because its license is released whenever a client is placed on the pool.
// ─────────────────────────────────────────────────────────────────────────────

interface OperatorIdentity {
  impersonationEmail: string;
  consoleEmail?: string | null;
}

interface OperatorPlacement extends OperatorIdentity {
  placeholderDomain?: string | null;
}

const norm = (s: string) => s.trim().toLowerCase();

/** True when `email` is the pool's operator admin. */
export function isOperatorEmail(admin: OperatorIdentity, email: string | null | undefined): boolean {
  if (!email) return false;
  const e = norm(email);
  return [admin.impersonationEmail, admin.consoleEmail].some((x) => !!x && norm(x) === e);
}

/** True once the pool has been recycled and its operator lives on the permanent sub-domain. */
export function operatorOnSubdomain(admin: OperatorPlacement): boolean {
  const sub = admin.placeholderDomain ? norm(admin.placeholderDomain) : "";
  return sub !== "" && norm(admin.impersonationEmail).endsWith(`@${sub}`);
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
 * True for accounts that belong to us rather than to a client: the operator admin,
 * and a legacy "Reset to available" placeholder admin while the pool is idle.
 * Used when counting a workspace's client users.
 */
export function isOurAccount(
  admin: OperatorIdentity & { isPlaceholder?: boolean | null; placeholderEmail?: string | null },
  email: string | null | undefined,
): boolean {
  if (isOperatorEmail(admin, email)) return true;
  return !!email && !!admin.isPlaceholder && !!admin.placeholderEmail && norm(admin.placeholderEmail) === norm(email);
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
