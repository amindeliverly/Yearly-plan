import { prisma } from "../../lib/database.js";

// ─────────────────────────────────────────────────────────────────────────────
// Which pools can take a client. One pool holds one client, and every client's
// first user becomes super-admin of the whole workspace, so a new client may only
// go into a pool that is truly empty. Rules, in order:
//   1. the pool is active and no recycle (migration) is running on it
//   2. the system can act in it (accessStatus "ok", from a sync or an audit)
//   3. it holds no other client's live order domains (nor a legacy client record
//      or a legacy provisioning job still in flight)
//   4. if it holds none of this client's either: the workspace has no users
//      besides our own admin, and (when audited) no domains other than the pool's
//      own and its system sub-domain
// A pool that already holds this client's domains accepts add-on orders.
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
  eligible: boolean;
  /** why the pool can't take this client (null when eligible) */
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
  opts: { clientId?: string | null } = {},
  db: Db = prisma,
): Promise<PoolCandidate[]> {
  const rows = await db.$queryRaw<
    Array<{
      id: string;
      display_name: string;
      domain: string;
      placeholder_domain: string | null;
      project_name: string | null;
      provider: string | null;
      total_licenses: number;
      free: number;
      access_status: string | null;
      workspace_user_count: number | null;
      workspace_domains: Array<{ domain?: string }> | null;
      client_ids: string[] | null;
      legacy_busy: boolean;
      recycling: boolean;
    }>
  >`
    SELECT
      a.id,
      a.display_name,
      a.domain,
      a.placeholder_domain,
      a.project_name,
      a.provider,
      a.total_licenses,
      COALESCE(s.free_licenses, a.total_licenses)::int AS free,
      a.access_status,
      a.workspace_user_count,
      a.workspace_domains,
      (
        SELECT array_agg(DISTINCT o.client_id)
        FROM order_domains d
        JOIN orders o ON o.id = d.order_id
        WHERE d.admin_account_id = a.id
          AND d.status::text <> 'cancelled'
          AND d.removed_at IS NULL
      ) AS client_ids,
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
      ) AS recycling
    FROM admin_accounts a
    LEFT JOIN current_license_status s ON s.admin_account_id = a.id
    WHERE a.status::text = 'active'
  `;

  const clientId = opts.clientId ?? null;
  const out = rows.map((r): PoolCandidate => {
    const clients = r.client_ids ?? [];
    const sameClient = !!clientId && clients.length > 0 && clients.every((c) => c === clientId);
    const ownDomains = new Set([r.domain, r.placeholder_domain].filter(Boolean).map((d) => d!.toLowerCase()));
    const leftovers = (r.workspace_domains ?? [])
      .map((d) => (d.domain ?? "").toLowerCase())
      .filter((d) => d && !ownDomains.has(d));

    let reason: string | null = null;
    if (r.recycling) {
      reason = "a recycle is still running on this pool";
    } else if (r.access_status !== "ok") {
      reason = r.access_status
        ? `no API access: ${ACCESS_LABEL[r.access_status] ?? r.access_status}`
        : "never checked: run an audit or a license sync first";
    } else if (clients.length > 0 && !sameClient) {
      reason = "already used by another client";
    } else if (!sameClient && r.legacy_busy) {
      reason = "used by a client of the old client flow";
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
      freeLicenses: Math.max(0, r.free),
      accessStatus: r.access_status,
      workspaceUserCount: r.workspace_user_count,
      sameClient,
      eligible: reason === null,
      reason,
    };
  });

  // Eligible first; this client's own pools before empty ones; then most free seats.
  return out.sort(
    (a, b) =>
      Number(b.eligible) - Number(a.eligible) ||
      Number(b.sameClient) - Number(a.sameClient) ||
      b.freeLicenses - a.freeLicenses ||
      a.displayName.localeCompare(b.displayName),
  );
}
