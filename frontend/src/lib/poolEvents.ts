// The life journey of a pool: labels for the event types the backend records.

/**
 * Plain labels for the pool events the backend records in a pool's life journey
 * (recordPoolEvent / recordPoolEventOnce). Our operator account is "our admin" here, as
 * everywhere else on the page.
 */
export const EVENT_LABEL: Record<string, string> = {
  // a client is placed
  pool_reclaimed: "Taken by a new order",
  domain_provisioned: "Users created",
  admin_granted: "Client's admin made super admin",
  client_admin_waiting: "Waiting for the client's admin",
  operator_handed_over: "Handed over to the client's admin",
  operator_removed: "Our admin removed",
  operator_remove_failed: "Our admin not removed yet",
  handover_reverted: "Hand-over undone",
  // a client is cancelled
  migration_enqueued: "Cancel queued",
  operator_creating: "Creating our admin",
  seat_freeing: "Freeing a seat for our admin",
  seat_freed: "Seat freed for our admin",
  operator_replaced: "Our admin's account replaced",
  way_in_used: "Way-in account used",
  operator_restored: "Our admin restored",
  operator_restore_failed: "Our admin not brought back",
  // a client's own workspace is cancelled: recycled into a pool of ours
  operator_created: "Our admin created on our sub-domain",
  client_users_deleted: "Client's users deleted (its admin too)",
  domain_removed: "Client domain removed",
  way_in_removed: "Way-in account removed",
  way_in_remove_failed: "Way-in account not deleted",
  way_in_kept: "Way-in account kept (client stays)",
  client_admins_demoted: "Client's admins demoted",
  domain_users_purged: "Domain users deleted",
  domain_cancelled: "Domain cancelled",
  domain_remove_failed: "Domain removal failed",
  operator_password_set: "Our admin's password set",
  operator_secured: "Our admin secured",
  operator_secure_failed: "Securing our admin failed",
  pool_available: "Available for a new client",
  pool_not_empty: "Not offered yet: more than our admin in it",
  // recycle and placeholders
  impersonation_migrated: "Our admin moved to the sub-domain",
  rotated_to_placeholder: "Reset to available",
  placeholder_remove_failed: "Placeholder admin not deleted",
  operator_license_release_failed: "Our admin's seat not freed",
  // records and access
  client_adopted: "Existing client recorded",
  records_synced: "Records saved from Google",
  access_lost: "Access lost",
  access_restored: "Access restored",
  // no longer recorded (the pool row keeps this state now); kept for older history
  operator_removal_pending: "Our admin's removal pending",
};

/**
 * A pool event's label: the plain one above, else its type read as a sentence in
 * sentence case, with the operator called "our admin" and the client's admin as such
 * ("operator_removal_failed" → "Our admin removal failed", "client_admins_demoted" →
 * "Client's admins demoted", "dwd_lost" → "API access lost").
 */
export function eventLabel(type: string): string {
  const known = EVENT_LABEL[type];
  if (known) return known;
  const s = type
    .toLowerCase()
    .split(/[._\s-]+/)
    .filter(Boolean)
    .join(" ")
    .replace(/\bclient admin(s?)\b/g, "client's admin$1")
    .replace(/\boperator(s?)\b/g, "our admin$1")
    .replace(/\bdwd\b/g, "API access");
  return s.charAt(0).toUpperCase() + s.slice(1);
}
