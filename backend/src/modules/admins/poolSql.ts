import { Prisma } from "@prisma/client";
import { MIN_RECYCLED_POOL_SEATS } from "./poolOperator.js";

// SQL counterparts of poolOperator.ts rules, for lists and counts that filter in the
// database. `a` is the admin_accounts alias.

/**
 * A recycled pool, as recycledSubdomain (poolOperator.ts) reads one: it has a system
 * sub-domain, it is not a legacy "Reset to available" pool (a separate placeholder admin
 * of ours that is neither the run-as nor the console account), and our operator's
 * address (in charge, or kept for the hand-back) is on that sub-domain.
 */
export const RECYCLED_POOL_SQL = Prisma.sql`(
  btrim(COALESCE(a.placeholder_domain, '')) <> ''
  AND NOT (
    a.is_placeholder
    AND btrim(COALESCE(a.placeholder_email, '')) <> ''
    AND lower(btrim(a.placeholder_email)) <> lower(btrim(a.impersonation_email))
    AND (btrim(COALESCE(a.console_email, '')) = '' OR lower(btrim(a.placeholder_email)) <> lower(btrim(a.console_email)))
  )
  AND (
    right(lower(btrim(a.impersonation_email)), length(btrim(a.placeholder_domain)) + 1) = '@' || lower(btrim(a.placeholder_domain))
    OR right(lower(btrim(COALESCE(a.placeholder_email, ''))), length(btrim(a.placeholder_domain)) + 1) = '@' || lower(btrim(a.placeholder_domain))
  )
)`;

/**
 * "Empty, ready for a new client" on the pools list and in the audit summary, by the pool
 * picker's rules for a new domain (poolEligibility.ts): active, reachable, a recycled pool
 * of ours (a client's own workspace, legacy pools included, never takes a new client),
 * no users besides our admin; no live order domain of any client (one awaiting DNS
 * included: its client holds the pool although Google has no user of it yet), no legacy
 * client domain or legacy provisioning job, no recycle or hand-back (migration task)
 * running, no domain left in Google besides the pool's own and its system sub-domain
 * (when audited); marked available (its last client's cancel finished and secured our
 * admin: isPlaceholder, and idleSince unless no domain of it was ever removed; a pool
 * added as ours only once idleSince is set) with 2 or more seats. NULL when the user
 * count is unknown.
 */
export const READY_FOR_NEW_CLIENT_SQL = Prisma.sql`(
  a.status::text = 'active' AND a.access_status = 'ok' AND a.workspace_user_count = 0
  AND NOT EXISTS (
    SELECT 1 FROM order_domains d
    WHERE d.admin_account_id = a.id AND d.status::text <> 'cancelled' AND d.removed_at IS NULL
  )
  AND NOT EXISTS (SELECT 1 FROM client_domains cd WHERE cd.admin_account_id = a.id AND cd.removed_at IS NULL)
  AND NOT EXISTS (
    SELECT 1 FROM provisioning_jobs j
    WHERE j.target_admin_id = a.id AND j.status::text IN ('pending', 'scheduled', 'running')
  )
  AND NOT EXISTS (
    SELECT 1 FROM migration_tasks t
    WHERE t.admin_account_id = a.id AND t.status::text IN ('pending', 'running', 'waiting')
  )
  AND NOT EXISTS (
    SELECT 1
    FROM jsonb_array_elements(CASE WHEN jsonb_typeof(a.workspace_domains::jsonb) = 'array' THEN a.workspace_domains::jsonb ELSE '[]'::jsonb END) w
    WHERE lower(COALESCE(w->>'domain', '')) <> ''
      AND lower(w->>'domain') <> lower(a.domain)
      AND lower(w->>'domain') <> lower(COALESCE(a.placeholder_domain, ''))
  )
  AND ${RECYCLED_POOL_SQL}
  AND a.is_placeholder AND a.total_licenses >= ${MIN_RECYCLED_POOL_SEATS}
  AND (
    a.idle_since IS NOT NULL
    OR (
      COALESCE(a.added_as, '') <> 'ours'
      AND NOT EXISTS (
        SELECT 1 FROM order_domains d
        WHERE d.admin_account_id = a.id AND d.status::text = 'cancelled' AND d.removed_at IS NOT NULL
      )
    )
  )
)`;

/** A legacy pool (isLegacyPool, poolOperator.ts): no system sub-domain, added before pool types existed. */
export const LEGACY_POOL_SQL = Prisma.sql`(NOT ${RECYCLED_POOL_SQL} AND COALESCE(a.added_as, '') NOT IN ('ours', 'client'))`;
