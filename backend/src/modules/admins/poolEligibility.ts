import { prisma } from "../../lib/database.js";
import { MIN_RECYCLED_POOL_SEATS, recycledSubdomain } from "./poolOperator.js";

// ─────────────────────────────────────────────────────────────────────────────
// Which pools can take a NEW domain. One pool holds one domain of one client: the
// domain's first user becomes super-admin of the whole workspace, so a new domain only
// goes into a pool of ours that is truly empty. Rules, in order:
//   1. the pool is active and no recycle or hand-back (migration task) is running on it
//   2. the system can act in it (accessStatus "ok", from a sync or an audit)
//   3. it is ours (a recycled pool: our sub-domain is the workspace primary). A client's
//      own workspace, legacy pools included, never takes a new domain: its first
//      client's domain is the primary
//   4. it holds no live order domain at all (this client's included: each new domain
//      of an order goes into a pool of its own), nor a legacy client record or a legacy
//      provisioning job still in flight
//   5. it is marked available (idle: its last client's cancel finished and secured our
//      admin, or, for a pool added as ours, Google showed nothing but our admin when it
//      was added) and has 2 or more seats (the client's admin needs a seat of its own
//      before our admin can be removed), the workspace has no users besides our own
//      admin, and (when audited) no domains other than the pool's own and its system
//      sub-domain
// Adding users to a domain the client already has (a pinned domain) goes to that
// domain's pool whatever this says (order.service.ts).
// ─────────────────────────────────────────────────────────────────────────────

export interface PoolCandidate {
  id: string;
  displayName: string;
  domain: string;
  projectName: string | null;
  provider: string | null;
  totalLicenses: number;
  freeLicenses: number;
  accessStatus: string | null;
  workspaceUserCount: number | null;
  /** the pool already holds this client's live domains */
  sameClient: boolean;
  /** takes a new domain */
  eligible: boolean;
  /** why the pool can't take a new domain (null when eligible) */
  reason: string | null;
}

const ACCESS_LABEL: Record<string, string> = {
  admin_missing: "the stored admin no longer exists in Google",
  dwd_missing: "API access (DWD) is not granted",
  not_admin: "the stored account is not an admin",
  suspended: "the account or workspace is suspended",
  error: "the last access check failed",
};

type Db = Pick<typeof prisma, "$queryRaw">;

/**
 * Every active pool, marked eligible or not for `clientId` (null = a brand-new client).
 * Pass a transaction client as `db` to read inside a transaction.
 */
export async function listPoolCandidates(
  opts: { clientId?: string | null; poolId?: string } = {},
  db: Db = prisma,
): Promise<PoolCandidate[]> {
  const rows = await db.$queryRaw<
    Array<{
      id: string;
      display_name: string;
      domain: string;
      impersonation_email: string;
      console_email: string | null;
      is_placeholder: boolean;
      idle_since: Date | null;
      placeholder_email: string | null;
      placeholder_domain: string | null;
      project_name: string | null;
      provider: string | null;
      total_licenses: number;
      free: number;
      access_status: string | null;
      workspace_user_count: number | null;
      workspace_domains: Array<{ domain?: string }> | null;
      added_as: string | null;
      client_ids: string[] | null;
      live_domains: string[] | null;
      legacy_busy: boolean;
      recycling: boolean;
      cancel_removed: boolean;
    }>
  >`
    SELECT
      a.id,
      a.display_name,
      a.domain,
      a.impersonation_email,
      a.console_email,
      a.is_placeholder,
      a.idle_since,
      a.placeholder_email,
      a.placeholder_domain,
      a.project_name,
      a.provider,
      a.total_licenses,
      COALESCE(s.free_licenses, a.total_licenses)::int AS free,
      a.access_status,
      a.workspace_user_count,
      a.workspace_domains,
      a.added_as,
      (
        SELECT array_agg(DISTINCT o.client_id)
        FROM order_domains d
        JOIN orders o ON o.id = d.order_id
        WHERE d.admin_account_id = a.id
          AND d.status::text <> 'cancelled'
          AND d.removed_at IS NULL
      ) AS client_ids,
      (
        SELECT array_agg(DISTINCT d.domain ORDER BY d.domain)
        FROM order_domains d
        WHERE d.admin_account_id = a.id
          AND d.status::text <> 'cancelled'
          AND d.removed_at IS NULL
      ) AS live_domains,
      (
        EXISTS (SELECT 1 FROM client_domains cd WHERE cd.admin_account_id = a.id AND cd.removed_at IS NULL)
        OR EXISTS (
          SELECT 1 FROM provisioning_jobs j
          WHERE j.target_admin_id = a.id AND j.status::text IN ('pending', 'scheduled', 'running')
        )
      ) AS legacy_busy,
      EXISTS (
        SELECT 1 FROM migration_tasks t
        WHERE t.admin_account_id = a.id
          AND t.status::text IN ('pending', 'running', 'waiting')
      ) AS recycling,
      EXISTS (
        SELECT 1 FROM order_domains d
        WHERE d.admin_account_id = a.id AND d.status::text = 'cancelled' AND d.removed_at IS NOT NULL
      ) AS cancel_removed
    FROM admin_accounts a
    LEFT JOIN current_license_status s ON s.admin_account_id = a.id
    WHERE a.status::text = 'active'
      AND (${opts.poolId ?? null}::text IS NULL OR a.id = ${opts.poolId ?? null}::text)
  `;

  const clientId = opts.clientId ?? null;
  const out = rows.map((r): PoolCandidate => {
    const clients = r.client_ids ?? [];
    const sameClient = !!clientId && clients.length > 0 && clients.every((c) => c === clientId);
    const ownDomains = new Set([r.domain, r.placeholder_domain].filter(Boolean).map((d) => d!.toLowerCase()));
    const leftovers = (r.workspace_domains ?? [])
      .map((d) => (d.domain ?? "").toLowerCase())
      .filter((d) => d && !ownDomains.has(d));
    const recycled =
      recycledSubdomain({
        impersonationEmail: r.impersonation_email,
        consoleEmail: r.console_email,
        isPlaceholder: r.is_placeholder,
        placeholderEmail: r.placeholder_email,
        placeholderDomain: r.placeholder_domain,
      }) !== null;
    // A recycled pool without a client is offered only once it is marked available
    // (isPlaceholder: markPoolIdleIfEmpty, after its last client's cancel secured our
    // admin; a placement clears it), and not while a cancel's end never ran on it (no
    // idleSince although a domain of it was removed; a primary swap sets isPlaceholder
    // before its removal): until then our admin may still carry what that client set. A
    // pool added as ours is offered once Google showed nothing but our admin in it
    // (idleSince, set by the audit after it was added).
    const unconfirmed = recycled && r.added_as === "ours" && r.is_placeholder && r.idle_since === null && !r.cancel_removed;
    const notAvailable =
      clients.length === 0 && recycled && (unconfirmed || !(r.is_placeholder && (r.idle_since !== null || !r.cancel_removed)));
    // A recycled pool without a client and with fewer than 2 seats: our operator holds
    // its seat until the client's admin works, so no seat is for sale (see takesSoldSeat).
    // The snapshot can predate a seat-count edit, and a pool never synced has none.
    const tooSmall = clients.length === 0 && r.total_licenses < MIN_RECYCLED_POOL_SEATS && recycled;

    const liveDomains = r.live_domains ?? [];
    let reason: string | null = null;
    if (r.recycling) {
      reason = "a recycle is still running on this pool";
    } else if (r.access_status !== "ok") {
      reason = r.access_status
        ? `no API access: ${ACCESS_LABEL[r.access_status] ?? r.access_status}`
        : "never checked: run an audit or a license sync first";
    } else if (!recycled) {
      reason =
        r.added_as === "client"
          ? "a client's own workspace: its client's domain is the primary, so it can't take a new client (it can once that client is cancelled and the pool recycled)"
          : "old-style pool: its first client's domain is still primary, so it can't take a new client";
    } else if (clients.length > 0 && !sameClient) {
      reason = "already used by another client";
    } else if (clients.length > 0) {
      reason = `already holds this client's domain ${liveDomains.slice(0, 3).join(", ")}: each new domain goes into an empty pool of its own (adding users to that domain still goes here)`;
    } else if (r.legacy_busy) {
      reason = "used by a client of the old client flow";
    } else if (unconfirmed) {
      reason =
        "added as one of our pools, but Google showed accounts or domains in it besides our admin and its sub-domain (see the pool's history), or the check after adding it has not finished. Remove them in Google, then run an audit";
    } else if (notAvailable) {
      reason = r.cancel_removed
        ? "its last client's cancel has not finished (our admin is not secured yet, see the pool's history). Press Finish cancel on that client's cancelled domain, or Retry on its cancel task: either finishes it, or says what stops it"
        : "it is not marked available: no finished cancel is on record since its last client, so our admin was not secured for a new client. Check the pool's history and finish that client's cancel";
    } else if (tooSmall) {
      reason =
        `it has ${r.total_licenses === 1 ? "only 1 seat" : `${r.total_licenses} seats`}, and a recycled pool ` +
        `needs ${MIN_RECYCLED_POOL_SEATS} or more (our admin keeps its seat until the client's admin works, and ` +
        "the client's admin needs one of its own). Add a seat in Google, then raise this pool's purchased seats to match";
    } else if (clients.length === 0 && r.workspace_user_count === null) {
      reason = "user count unknown: run an audit first";
    } else if (clients.length === 0 && (r.workspace_user_count ?? 0) > 0) {
      reason = `not empty: ${r.workspace_user_count} user(s) in Google that no order records`;
    } else if (clients.length === 0 && leftovers.length > 0) {
      reason = `still holds domain(s) a previous client left: ${leftovers.slice(0, 3).join(", ")}`;
    }
    return {
      id: r.id,
      displayName: r.display_name,
      domain: r.domain,
      projectName: r.project_name,
      provider: r.provider,
      totalLicenses: r.total_licenses,
      // no seat for sale on a recycled pool that is too small or not available, whatever an old snapshot says
      freeLicenses: tooSmall || notAvailable ? 0 : Math.max(0, r.free),
      accessStatus: r.access_status,
      workspaceUserCount: r.workspace_user_count,
      sameClient,
      eligible: reason === null,
      reason,
    };
  });

  // Eligible first; then most free seats.
  return out.sort(
    (a, b) =>
      Number(b.eligible) - Number(a.eligible) ||
      b.freeLicenses - a.freeLicenses ||
      a.displayName.localeCompare(b.displayName),
  );
}
