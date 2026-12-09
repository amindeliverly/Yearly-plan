export type StaffRole = "super_admin" | "admin" | "support" | "read_only";
export type PaymentMethod = "stripe" | "manual";
export type ManualPaymentGateway = "bank" | "wise" | "others";

export interface User {
  sub: string;
  email: string;
  role: StaffRole;
}

export interface StaffUser {
  id: string;
  email: string;
  fullName: string | null;
  role: StaffRole;
  isActive: boolean;
  lastLoginAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface Employee {
  id: string;
  fullName: string;
  email: string;
  phone: string | null;
  role: string | null;
  isActive: boolean;
  joinedAt: string | null;
  notes: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface AdminAccount {
  id: string;
  display_name: string;
  primary_email: string;
  domain: string;
  impersonation_email: string;
  status: "active" | "suspended" | "decommissioned";
  total_licenses: number;
  used_licenses: number | null;
  free_licenses: number | null;
  license_synced_at: string | null;
  customer_id: string | null;
  sku_id?: string | null;
  product_id?: string | null;
  project_name: string | null;
  project_sheet: string | null;
  provider: string | null;
  admin_created_at: string | null;
  // Last access check (license sync or audit). null = never checked.
  access_status?: AccessStatus | null;
  access_checked_at?: string | null;
  access_error?: string | null;
  /**
   * users in Google that are not ours: in our pools every user besides our admin, in a
   * client's own workspace every user, the client's admin included (an older API left
   * that admin out: lib/poolIdentity.ts seatSplit folds it back in)
   */
  workspace_user_count?: number | null;
  /** the same count under its console name, "client users" (newer API) */
  client_users?: number | null;
  /** super-admins in Google other than our operator admin */
  workspace_admin_count?: number | null;
  /**
   * "Empty, ready for a new client", as the access filter counts it: reachable, no users
   * besides our admin, and a recycled pool marked available with 2 or more seats
   */
  ready_for_new_client?: boolean;
  /** whose workspace the pool is (see PoolType); absent from an older API */
  poolType?: PoolType;
  /** a pool added before pool types existed (see AdminAccountRecord.legacyPool) */
  legacyPool?: boolean;
}

/**
 * Whose workspace a pool is (lib/poolIdentity.ts):
 *   ours   — on our own sub-domain (placeholderDomain set), the workspace primary: while
 *            no client holds it, only our admin is in it and it is offered to new clients;
 *            while a client holds it, the client's admin runs it and ours is deleted
 *   client — "Client A's workspace": bought on the client's own domain, its primary. The
 *            stored admin is the client's admin, whose access the system works through:
 *            one of the client's users, holding a client seat. New clients are never
 *            placed in it; when its client cancels, it is recycled onto our sub-domain.
 */
export type PoolType = "ours" | "client";

/**
 * POST /api/admins/verify (Verify DWD). On success it also says which pool type the
 * workspace looks like, from the super admin's domain: one of our System Domains or a
 * sub-domain of one is "ours". Absent from an older API.
 */
export interface VerifyAdminResult {
  ok: boolean;
  customerId?: string;
  customerDomain?: string;
  verified?: boolean;
  error?: string;
  hint?: string;
  detectedPoolType?: PoolType;
  /** why, in plain English, e.g. "x.dukori.com is a sub-domain of dukori.com, one of our System Domains" */
  poolTypeReason?: string;
}

/**
 * Can the system act in a pool's workspace through its stored admin?
 *   ok            — works
 *   admin_missing — Google doesn't know the admin any more (deleted, renamed, workspace gone)
 *   dwd_missing   — the workspace never granted our service account its scopes
 *   not_admin     — the account exists but isn't an admin
 *   suspended     — the account or workspace is suspended
 *   error         — the check failed for another reason; try again
 */
/**
 * GET /api/admins/:id: the stored pool record as the database returns it
 * (camelCase keys), without its secrets. The list rows (AdminAccount) are
 * snake_case; this one is not.
 */
export interface AdminAccountRecord {
  id: string;
  displayName: string;
  primaryEmail: string;
  customerId: string | null;
  domain: string;
  impersonationEmail: string;
  projectName: string | null;
  projectSheet: string | null;
  projectId: string | null;
  provider: string | null;
  consoleEmail: string | null;
  recoveryEmail: string | null;
  proxyId: string | null;
  accessStatus: AccessStatus | null;
  accessCheckedAt: string | null;
  adminCreatedAt: string | null;
  status: "active" | "suspended" | "decommissioned";
  totalLicenses: number;
  licenseSyncedAt: string | null;
  notes: string | null;
  createdAt: string;
  updatedAt: string;
  passwordSet: boolean;
  consolePasswordSet: boolean;
  /**
   * Who "our" admin is (see lib/poolIdentity.ts). isPlaceholder marks an idle pool;
   * placeholderDomain is a recycled pool's permanent system sub-domain (or a legacy
   * "Reset to available" placeholder's domain); placeholderEmail is our operator's
   * address on that sub-domain (or the legacy placeholder admin). Absent from an older API.
   */
  isPlaceholder?: boolean;
  placeholderEmail?: string | null;
  placeholderDomain?: string | null;
  idleSince?: string | null;
  /** whose workspace the pool is (see PoolType); absent from an older API */
  poolType?: PoolType;
  /**
   * A pool added before pool types existed (a client's own workspace): its data stays as
   * it is. The system never recycles, imports or cleans it up, and it never takes a new
   * client. Absent from an older API.
   */
  legacyPool?: boolean;
}

export type AccessStatus = "ok" | "admin_missing" | "dwd_missing" | "not_admin" | "suspended" | "error";

/**
 * Admin Pools list filter: one status, or a group. "empty" = reachable with no
 * users besides our admin; "in_use" = reachable and not empty.
 */
export type AccessFilter = AccessStatus | "problem" | "unchecked" | "empty" | "in_use";

/** A pool as offered by the New Order picker for one client. */
export interface PoolCandidate {
  id: string;
  displayName: string;
  domain: string;
  projectName: string | null;
  provider: string | null;
  totalLicenses: number;
  freeLicenses: number;
  accessStatus: AccessStatus | null;
  workspaceUserCount: number | null;
  /** the pool already holds this client's domains (add-on order) */
  sameClient: boolean;
  eligible: boolean;
  /** why the pool can't take this client; null when eligible */
  reason: string | null;
}

export interface PoolAuditSummary {
  /** pool counts keyed by access status, plus "unchecked" */
  byStatus: Partial<Record<AccessStatus | "unchecked", number>>;
  /** reachable active pools with no users besides our admin */
  emptyPools: number;
  lastCheckedAt: string | null;
  queue: { waiting: number; active: number };
}

export interface PoolWorkspaceUserRow {
  id: string;
  email: string;
  fullName: string | null;
  googleUserId: string | null;
  isAdmin: boolean;
  isDelegatedAdmin: boolean;
  /**
   * an account of ours: our operator admin (the account the system acts as) or a legacy
   * placeholder admin. An older API also marked a client's own workspace's admin, which the
   * system acts as too but which is the client's: pages name that one the client's admin.
   */
  isOperator: boolean;
  /** the account the system works through in this pool (the stored admin); absent from an older API */
  isRunAs?: boolean;
  suspended: boolean;
  orgUnitPath: string | null;
  googleCreatedAt: string | null;
  lastLoginAt: string | null;
  auditedAt: string;
}

/** A domain of a pool's workspace, as the last audit found it in Google. */
export interface WorkspaceDomain {
  domain: string;
  isPrimary: boolean;
  verified: boolean;
}

export interface PoolWorkspace {
  id: string;
  displayName: string;
  impersonationEmail: string;
  accessStatus: AccessStatus | null;
  accessCheckedAt: string | null;
  accessError: string | null;
  /** users in Google that are not ours (see AdminAccount.workspace_user_count) */
  workspaceUserCount: number | null;
  workspaceAdminCount: number | null;
  workspaceDomains: WorkspaceDomain[];
  /** from the last successful audit; kept when a later audit fails */
  users: PoolWorkspaceUserRow[];
}

/**
 * A pool as Google counts it (last license sync and audit), next to our own
 * records in AdminUsage. Same numbers as the Admin pools list.
 */
export interface PoolGoogleFacts {
  totalLicenses: number;
  /** seats used per the last license sync: client users plus our admin when it holds a seat */
  usedLicenses: number | null;
  freeLicenses: number | null;
  syncedAt: string | null;
  /**
   * the client's users in Google (workspaceUserCount): in a client's own workspace every
   * user, the client's admin included; in our pools every user besides our admin
   */
  clientUsers: number | null;
  /**
   * 1 when our admin's seat is counted among the used ones, 0 when it isn't, null when
   * unknown. 0 in a client's own workspace (no account of ours is in it; an older API
   * counted the client's admin here, as if it were ours), on a recycled pool a client
   * holds (our admin is removed), and on an idle recycled pool with 2 or more seats (no
   * client domain live on it, no account but ours in Google), where Google still counts
   * our admin's seat but it is shown as free because our admin is removed when the next
   * client is handed the pool. A 1-seat recycled pool always counts it: the client's
   * admin needs a seat of its own first.
   */
  ourAdminSeat: 0 | 1 | null;
  accessStatus: AccessStatus | null;
  accessCheckedAt: string | null;
  /** the workspace's primary domain, from the last audit */
  primaryDomain: string | null;
  workspaceDomains: WorkspaceDomain[];
  /**
   * True while a client holds a recycled pool: our own admin is removed and the
   * system works through the client's super admin (runsAs) until the client is
   * cancelled. Absent from an older API.
   */
  runsAsClientAdmin?: boolean;
  /** the account the system acts through in this workspace; absent from an older API */
  runsAs?: string;
  /** whose workspace the pool is, when the API sends it here too (see PoolType) */
  poolType?: PoolType;
  /** a pool added before pool types existed (see AdminAccountRecord.legacyPool) */
  legacyPool?: boolean;
}

/**
 * POST /api/pool-audit/pools/:id/save-live: what Google holds now, saved as our
 * records for one pool. A dry run (the default) only plans.
 *   import    — the pool has no records yet: create a client and an order for its users
 *   update    — bring the pool's records up to date with Google
 *   nothing   — our records already match Google
 *   busy      — something else is changing this pool right now; try again later
 *   no_access — the system can't get into this workspace
 */
export type SaveLiveMode = "import" | "update" | "nothing" | "busy" | "no_access";

export interface SaveLiveReport {
  dryRun: boolean;
  mode: SaveLiveMode;
  /** one plain sentence for the UI, no trailing period */
  message: string;
  added: Array<{ email: string; fullName: string | null; domain: string }>;
  /** from === to when only the name changed */
  renamed: Array<{ from: string; to: string; fullName: string | null }>;
  removed: Array<{ email: string }>;
  newDomains: string[];
  seatChanges: Array<{ orderNumber: string; from: number; to: number }>;
  /** Google users that can't be recorded on this pool, and why */
  skipped?: Array<{ email: string; reason: string }>;
  /** the client and order an import creates (mode "import") */
  adopt?: AdoptReport;
}

export interface AdoptReport {
  dryRun: boolean;
  clients: number;
  orders: number;
  pools: number;
  domains: number;
  users: number;
  plan: Array<{ client: string; email: string; pools: number; domains: number; users: number }>;
  skipped: Array<{ pool: string; reason: string }>;
  notReady: { notAudited: number; noAccess: number; empty: number };
}

export interface WorkspaceUser {
  primaryEmail: string;
  fullName: string | null;
  suspended: boolean;
  isAdmin: boolean;
  /**
   * our operator admin (or a legacy placeholder admin), not a client user; absent from an
   * older API. An older API also marked a client's own workspace's admin, which is the
   * client's: pages name it the client's admin and count it as a client user.
   */
  isOurAdmin?: boolean;
  /** the account the system works through in this workspace; absent from an older API */
  isRunAs?: boolean;
  lastLoginTime: string | null;
  creationTime: string | null;
}

export interface WorkspaceUsersResult {
  ok: true;
  /** whose workspace the pool is (see PoolType); absent from an older API */
  poolType?: PoolType;
  /** every user in Google, our admin included */
  total: number;
  /**
   * seats used, counted like the license sync (on an idle recycled pool our admin's
   * seat is counted as free, although Google still counts it); absent from an older API
   */
  used?: number;
  totalLicenses: number;
  free: number;
  customerId: string;
  users: WorkspaceUser[];
}

export interface ProjectRow {
  projectName: string;
  projectId: string | null;
  code: string | null;
  adminCount: number;
  totalLicenses: number;
  used: number;
  free: number;
}

export interface ProjectDetail {
  projectName: string;
  projectId: string | null;
  code: string | null;
  notes: string | null;
  adminCount: number;
  totals: {
    totalLicenses: number;
    totalDomainsEver: number;
    activeDomains: number;
    totalUsersEver: number;
    activeUsers: number;
    uniqueClients: number;
    uniqueOrders: number;
  };
  pools: AdminUsage[];
  /** the orders placed in this project on New Order (absent from an older API) */
  orders?: ProjectOrder[];
}

export interface ProjectOrder {
  id: string;
  orderNumber: string;
  externalId: string | null;
  status: OrderStatus;
  createdAt: string;
  client: { id: string; fullName: string; email: string };
}

/** Which orders a bulk cancel covers: ticked orders, a client's orders or a project's orders. */
export type BulkCancelScope = { orderIds: string[] } | { clientId: string } | { projectId: string };

/** One order of a bulk cancel's preview; skip null: it is cancelled. */
export interface BulkCancelOrder {
  id: string;
  orderNumber: string;
  externalId: string | null;
  status: OrderStatus;
  client: { id: string; fullName: string; email: string };
  domains: number;
  pools: number;
  users: number;
  skip: "closed" | "old_pool" | null;
  reason: string | null;
}

export interface BulkCancelPreview {
  orders: BulkCancelOrder[];
  totals: { orders: number; domains: number; pools: number; users: number; leftOut: number };
}

export interface Client {
  id: string;
  fullName: string;
  email: string;
  companyName: string | null;
  phone: string | null;
  assignedAdminId: string | null;
  primaryDomain: string;
  status: "active" | "suspended" | "cancelled" | "pending_cancel" | "transferred";
  provisionedAt: string | null;
  cancelledAt: string | null;
  assignedAdmin?: {
    id: string;
    displayName: string;
    primaryEmail: string;
    domain: string;
  } | null;
  summary?: ClientRowSummary;
}

export interface ClientRowSummary {
  activeOrders: number;
  activeAccounts: number;
  mrr: number;
  currency: string | null;
  pendingPayment: number;
  failedPayment: number;
  suspended: number;
}

export interface ProvisioningJob {
  id: string;
  jobType: "provision" | "deprovision" | "transfer" | "license_sync" | "domain_add" | "domain_remove";
  status: "pending" | "scheduled" | "running" | "completed" | "failed" | "rolled_back" | "cancelled";
  clientId: string | null;
  sourceAdminId: string | null;
  targetAdminId: string | null;
  initiatedBy: string | null;
  payload: unknown;
  result: unknown;
  errorMessage: string | null;
  retryCount: number;
  scheduledFor: string | null;
  startedAt: string | null;
  completedAt: string | null;
  createdAt: string;
  client?: { id: string; fullName: string; primaryDomain: string } | null;
}

export interface LicenseSummary {
  totalAdmins: number;
  totalCapacity: number;
  totalUsed: number;
  totalFree: number;
  /** Pools New Order offers a new domain (empty pools of ours). */
  readyPools: number;
  /** Every seat of those pools: our admin's seat is freed when the client comes. */
  freeForNewClients: number;
  /** Free seats in all other pools: a client's unused seats, and old-style pools. */
  unusedNotForSale: number;
  critical: number;
  low: number;
  healthy: number;
}

export interface AuditLog {
  id: string;
  eventType: string;
  actorType: "staff" | "system" | "api";
  actorEmail: string | null;
  targetType: string | null;
  targetId: string | null;
  targetLabel: string | null;
  adminAccountId: string | null;
  ipAddress: string | null;
  payload: unknown;
  severity: "info" | "warning" | "error" | "critical";
  createdAt: string;
}

export interface Subscription {
  id: string;
  entityType: "admin_account" | "client";
  entityId: string;
  subscriptionType: string;
  seatsPurchased: number;
  startDate: string;
  endDate: string;
  renewalDate: string;
  costPerSeat: string | null;
  status: "active" | "expired" | "cancelled" | "pending_renewal";
  autoRenew: boolean;
}

export type OrderStatus =
  | "pending"
  | "provisioning"
  | "active"
  | "partially_active"
  | "suspended"
  | "pending_delete"
  | "cancelled"
  | "deleted"
  | "expired";

export type DomainVerifyStatus =
  | "unverified"
  | "pending_dns"
  | "verifying"
  | "verified"
  | "failed";

/**
 * "cancelling": the domain is being removed. A queued task (a hand-back or a primary-domain
 * recycle) is on it, or Google refused the removal and the domain waits for a new cancel.
 */
export type OrderDomainStatus =
  | "pending_provision"
  | "provisioning"
  | "active"
  | "cancelling"
  | "failed"
  | "cancelled";

export interface SystemDomain {
  id: string;
  domain: string;
  label: string | null;
  active: boolean;
  notes: string | null;
  createdAt: string;
  updatedAt: string;
  /**
   * Which of our DNS accounts holds the domain's zone, and is it live? The recycle
   * publishes each pool's sub-domain verification record through that account.
   */
  dns?: DnsZoneCheck;
}

// ── DNS accounts (any provider, ours or a client's) ─────────────────────────

export type DnsProviderKind =
  | "cloudflare"
  | "godaddy"
  | "namecheap"
  | "porkbun"
  | "spaceship"
  | "dynadot"
  | "namesilo"
  | "namecom"
  | "gandi"
  | "dnsimple";

export interface DnsCredentialField {
  key: string;
  label: string;
  /** write-only: never sent back by the server */
  secret: boolean;
  required: boolean;
  placeholder?: string;
  help?: string;
}

export interface DnsProviderInfo {
  kind: DnsProviderKind;
  label: string;
  /** false: record writes have not run live through ALMS yet ("Not tested") */
  tested: boolean;
  /** credential modes; the chosen mode's id is sent as authType */
  modes: Array<{ id: string; label: string; fields: DnsCredentialField[] }>;
  /** what the account owner must do before the key works */
  setup: string[];
  minTtl: number;
  docsUrl: string;
}

export interface DnsAccountRef {
  id: string;
  label: string;
  provider: DnsProviderKind;
  providerLabel: string;
}

export interface DnsAccount extends DnsAccountRef {
  /** masked reminder of whose key it is, e.g. "ops@deliverly.ai · key …a1b2" */
  hint: string | null;
  authType: string | null;
  /** set when the key is a client's own */
  clientId: string | null;
  clientName: string | null;
  isDefault: boolean;
  active: boolean;
  lastCheckedAt: string | null;
  lastCheckOk: boolean | null;
  lastError: string | null;
  createdAt: string;
  /** order domains (not cancelled) whose records go through this account */
  domainsInUse: number;
  /** the provider has passed a live record test through ALMS */
  tested: boolean;
}

export interface DnsAccountList {
  items: DnsAccount[];
  /** DATA_ENCRYPTION_KEY is set on the server (saving keys works) */
  encryptionReady: boolean;
}

export interface DnsAccountInput {
  provider: DnsProviderKind;
  label: string;
  authType?: string;
  /** field keys from DnsProviderInfo.modes[].fields */
  credentials: Record<string, string>;
  clientId?: string | null;
  isDefault?: boolean;
}

export interface DnsAccountPatch {
  label?: string;
  active?: boolean;
  isDefault?: boolean;
  clientId?: string | null;
  authType?: string;
  /** replaces every credential field (tested before saving) */
  credentials?: Record<string, string>;
}

export type DnsZoneCheck =
  | { state: "active"; zoneName: string; account: DnsAccountRef }
  | { state: "pending"; zoneName: string; zoneStatus: string; account: DnsAccountRef }
  | { state: "missing" }
  | { state: "not_configured" }
  | { state: "error"; error: string };

export interface DnsLookupResult {
  domain: string;
  /** every account whose zone holds the domain (active zones first) */
  matches: Array<{ account: DnsAccountRef; zoneName: string; zoneStatus: string }>;
  /** accounts that could not be asked (bad key, API down) */
  errors: Array<{ account: DnsAccountRef; error: string }>;
}

export interface PoolEvent {
  id: string;
  eventType: string;
  projectName: string | null;
  clientLabel: string | null;
  adminEmail: string | null;
  detail: string | null;
  createdAt: string;
}

export type OrderUserStatus = "pending" | "active" | "failed" | "deleted";

export interface OrderUserRow {
  id: string;
  email: string;
  emailPrefix: string;
  fullName: string;
  givenName: string | null;
  familyName: string | null;
  status: OrderUserStatus;
  isWorkspaceAdmin: boolean;
  googleUserId: string | null;
  tempPassword: string | null;
  provisionedAt: string | null;
  errorMessage: string | null;
}

export interface OrderDomainRow {
  id: string;
  domain: string;
  seatsRequested: number;
  status: OrderDomainStatus;
  verificationStatus: DomainVerifyStatus;
  verificationToken: string | null;
  verifyLastError: string | null;
  verifiedAt: string | null;
  removedAt?: string | null;
  /**
   * A cancelled domain whose cancel did not finish: its recycled pool is not offered to
   * new clients until our admin is secured (Finish cancel, or the sweep, finishes it).
   */
  cancelUnfinished?: boolean;
  adminAccount: {
    id: string;
    displayName: string;
    domain: string;
    impersonationEmail?: string;
  } | null;
  /**
   * The DNS account that holds this domain's zone: chosen on the order, or found the
   * first time a record was published. null: found at publish time (auto-detect).
   * Absent from an older API.
   */
  dnsAccountId?: string | null;
  dnsAccount?: DnsAccountRef | null;
  users: OrderUserRow[];
  /** its DNS records for Google mail, verification first (none for an older order; absent from an older API) */
  records?: OrderDomainRecord[];
}

/** A DNS record a new order domain needs for Google mail. */
export type OrderRecordKind = "verification" | "mx" | "spf" | "dmarc";

/**
 * pending  — not written yet (the domain-verify sweep writes it within minutes)
 * added    — we added it (SPF: merged into the record that was there)
 * exists   — it was already there (Google's MX, an SPF that includes Google, any DMARC)
 * manual   — no DNS account of ours holds the zone: added by hand (value), then found in public DNS
 * conflict — staff must decide: other mail servers (Replace with Google MX), or two SPF records
 * failed   — the provider refused it (note: why)
 */
export type OrderRecordState = "pending" | "added" | "exists" | "manual" | "conflict" | "failed";

/** One record on the order page (GET /api/orders/:id). */
export interface OrderDomainRecord {
  kind: OrderRecordKind;
  state: OrderRecordState;
  /** full name, e.g. "example.com" or "_dmarc.example.com" */
  name: string;
  value: string;
  priority: number | null;
  note: string | null;
  addedAt: string | null;
}

/** One record on the Progress card. */
export interface OrderProgressRecord {
  kind: OrderRecordKind;
  /** "Google verification", "MX", "SPF" or "DMARC" */
  label: string;
  type: string;
  name: string;
  value: string;
  priority: number | null;
  state: OrderRecordState;
  note: string | null;
  /** when it was added, else last checked */
  at: string | null;
}

/** The project an order belongs to (its pools are stamped with it). */
export interface OrderProjectRef {
  id: string;
  code: string;
  name: string;
}

export interface OrderRow {
  id: string;
  orderNumber: string;
  clientId: string;
  subscriptionType: string;
  billingCycle: "monthly" | "yearly";
  totalSeats: number;
  costPerSeat: string | null;
  currency: string;
  startDate: string;
  endDate: string;
  renewalDate: string;
  status: OrderStatus;
  autoRenew: boolean;
  notes: string | null;
  platform: string | null;
  groupName: string | null;
  groupLink: string | null;
  dealClosedById: string | null;
  /** absent from an older API */
  projectId?: string | null;
  project?: OrderProjectRef | null;
  /** the order's reference on the order website (absent from an older API) */
  externalId?: string | null;
  /** the order-level DNS account chosen on New Order; null = auto-detect (absent from an older API) */
  dnsAccountId?: string | null;
  dnsAccount?: DnsAccountRef | null;
  dealClosedBy?: {
    id: string;
    fullName: string;
    email: string;
    role: string | null;
  } | null;
  paymentMethod: PaymentMethod;
  manualPaymentGateway: ManualPaymentGateway | null;
  manualBillingInfo: string | null;
  manuallyPaid: boolean;
  manuallyPaidAt: string | null;
  suspendedAt: string | null;
  scheduledSuspendAt: string | null;
  scheduledDeleteAt: string | null;
  reactivatedAt: string | null;
  createdAt: string;
  client: {
    id: string;
    fullName: string;
    email: string;
    companyName: string | null;
  };
  domains: OrderDomainRow[];
  _count?: { users: number };
  /**
   * (Billing > Suspended accounts) The order's deletion stopped and nothing retries it:
   * when, and why (the newest failed deletion). Staff deal with that, then press Delete now.
   */
  deleteStopped?: { at: string; reason: string } | null;
  /**
   * (order page) A recycled pool this order is on is still run by our admin, not yet
   * handed to the client's admin: Retry hands it over (after an import the system never
   * does that on its own).
   */
  handOverWaiting?: boolean;
}

/** POST /api/orders: what New Order sends. */
export interface CreateOrderInput {
  clientId?: string;
  /** an existing client is found by email */
  newClient?: { fullName: string; email: string; companyName?: string; phone?: string };
  /** absent: the default plan (plans live on the order website) */
  subscriptionType?: string;
  billingCycle?: "monthly" | "yearly";
  costPerSeat?: number;
  currency?: string;
  notes?: string;
  domains: Array<{
    domain: string;
    users: Array<{ emailPrefix: string; fullName: string; password?: string }>;
    /** absent: auto-pick */
    adminAccountId?: string;
    /** absent or null: the order's DNS account */
    dnsAccountId?: string | null;
  }>;
  platform?: string;
  groupName?: string;
  groupLink?: string;
  dealClosedById?: string;
  /** found or created by name (case ignored); labels the order only */
  projectName?: string;
  /** the order's reference on the order website; a duplicate is refused (409) */
  externalId?: string;
  /** absent or null: auto-detect each domain's DNS account */
  dnsAccountId?: string | null;
  paymentMethod?: PaymentMethod;
  manualPaymentGateway?: ManualPaymentGateway;
  manualBillingInfo?: string;
  manuallyPaid?: boolean;
}

// ── Order progress (GET /api/orders/:id/progress) ────────────────────────────

/** Where one domain of an order stands. */
export type OrderProgressPhase = "placing" | "active" | "cancelling" | "cancelled" | "failed";

/**
 * One step of a domain's placement or cancel:
 *   done    — finished (at: when)
 *   running — the system is on it now
 *   waiting — waiting for Google or for a seat (note: what for, and roughly how long)
 *   failed  — stopped (note: why, and what to do)
 *   todo    — comes later
 *   skipped — does not apply to this domain; not shown
 */
export type OrderProgressStepState = "done" | "running" | "waiting" | "failed" | "todo" | "skipped";

export interface OrderProgressStep {
  key: string;
  label: string;
  state: OrderProgressStepState;
  /** when it was done, or last changed */
  at: string | null;
  /** plain English: what it waits for and roughly how long, or the error and what to do */
  note: string | null;
}

export interface OrderProgressDomain {
  domainId: string;
  domain: string;
  poolId: string | null;
  poolName: string | null;
  phase: OrderProgressPhase;
  /**
   * A placement's steps, or a cancel's: the steps of its migration task, or one done step
   * when the cancel was done at once
   */
  steps: OrderProgressStep[];
  /** its DNS records for Google mail (empty for a cancel, or a domain the client already had; absent from an older API) */
  records?: OrderProgressRecord[];
}

export type OrderActivityTone = "info" | "success" | "warning" | "danger";

export interface OrderActivityEntry {
  at: string;
  text: string;
  tone: OrderActivityTone;
  /** the domain it is about, or null for the whole order */
  domain: string | null;
}

export interface OrderProgress {
  /** a step is running or waiting: the order page reads the progress again every 3 s */
  live: boolean;
  domains: OrderProgressDomain[];
  /** the pool events and order changes since the order was created: newest first, at most 30 */
  activity: OrderActivityEntry[];
}

export interface AdminUsage {
  admin: {
    id: string;
    displayName: string;
    domain: string;
    primaryEmail: string;
    impersonationEmail: string;
    totalLicenses: number;
    status: "active" | "suspended" | "decommissioned";
    skuId: string | null;
    productId: string | null;
    projectName: string | null;
    projectSheet: string | null;
    provider: string | null;
    adminCreatedAt: string | null;
    /** whose workspace the pool is, when the API sends it here too (see PoolType) */
    poolType?: PoolType;
  };
  stats: {
    totalDomainsEver: number;
    activeDomains: number;
    cancelledDomains: number;
    totalUsersEver: number;
    activeUsers: number;
    cancelledUsers: number;
    uniqueClientsEver: number;
    uniqueClientsActive: number;
  };
  domains: Array<{
    id: string;
    domain: string;
    status: OrderDomainStatus;
    verificationStatus: DomainVerifyStatus;
    seatsRequested: number;
    addedAt: string | null;
    removedAt: string | null;
    durationDays: number | null;
    userCount: number;
    activeUserCount: number;
    order: {
      id: string;
      orderNumber: string;
      status: OrderStatus;
      client: { id: string; fullName: string; email: string; companyName: string | null };
    };
  }>;
  users: Array<{
    id: string;
    email: string;
    fullName: string;
    status: OrderUserStatus;
    /** the domain's admin (its first user, made super admin); absent from an older API */
    isWorkspaceAdmin?: boolean;
    /**
     * a live record of the account the system works through: the client's admin (in a
     * client's own workspace, or a recycled pool a client holds); absent from an older API
     */
    isRunAs?: boolean;
    provisionedAt: string | null;
    deletedAt: string | null;
    durationDays: number | null;
    domain: string;
    order: {
      id: string;
      orderNumber: string;
      status: OrderStatus;
      client: { id: string; fullName: string; email: string; companyName: string | null };
    };
  }>;
  /**
   * The pool as Google counts it. Optional only so a page served by an older API
   * still renders; the current API always sends it.
   */
  google?: PoolGoogleFacts;
}

export type DomainKind = "admin_pool" | "client_order";

export interface DomainHealthRow {
  id: string;
  kind: DomainKind;
  domain: string;
  adminPool: {
    id: string;
    displayName: string;
    primaryEmail: string;
    status: string;
    totalLicenses?: number;
  } | null;
  client?: { id: string; fullName: string; email: string; companyName: string | null } | null;
  order?: { id: string; orderNumber: string; status: string } | null;
  status: string;
  verificationStatus?: string;
  addedAt?: string | null;
  removedAt?: string | null;
  userCount?: number;
  activeUserCount?: number;
}

export interface DnsCheckResult {
  domain: string;
  txt: { value: string; isGoogleVerification: boolean }[];
  mx: { exchange: string; preference: number }[];
  hasGoogleMx: boolean;
  spf: string | null;
  hasGoogleSpf: boolean;
  error?: string;
  checkedAt: string;
}

export interface DomainSearchResult {
  domain: string;
  found: boolean;
  matches: Array<{
    id: string;
    domain: string;
    status: OrderDomainStatus;
    verificationStatus: DomainVerifyStatus;
    seatsRequested: number;
    order: {
      id: string;
      orderNumber: string;
      status: OrderStatus;
      client: { id: string; fullName: string; email: string; companyName: string | null };
    };
    adminAccount: {
      id: string;
      displayName: string;
      domain: string;
      impersonationEmail: string;
    } | null;
    users: Array<{ id: string; email: string; status: OrderUserStatus }>;
  }>;
}

export interface ListResult<T> {
  items: T[];
  total: number;
  limit: number;
  offset: number;
}

// ── Migrations (cancels that change a pool's admin side) ─────────────────────
export type MigrationRunStatus = "running" | "completed" | "partial" | "failed";
export type MigrationTaskStatus = "pending" | "running" | "waiting" | "succeeded" | "failed";
export type MigrationStepStatus = "pending" | "running" | "done" | "failed" | "waiting";

export interface MigrationStep {
  key: string;
  label: string;
  status: MigrationStepStatus;
  message?: string;
  at?: string;
  shots?: string[];
}

export interface MigrationRunSummary {
  id: string;
  label: string;
  projectName: string | null;
  status: MigrationRunStatus;
  totalTasks: number;
  counts: Record<string, number>;
  createdByEmail: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface MigrationTask {
  id: string;
  /**
   * primary_swap: the earlier primary-domain recycle (the client domain is swapped to the
   * sub-domain and the stored admin is renamed onto it);
   * client_handback: a cancel on a recycled pool the client holds (our admin is brought
   * back on the sub-domain, then the client's users and domain are removed);
   * pool_recycle: the cancel of a client's own workspace ("Client A"): our sub-domain is
   * added and made primary, our admin is created on it, then every user of the client
   * (its admin too) and its domains are deleted, and the pool is ours for new clients
   */
  kind?: "primary_swap" | "client_handback" | "pool_recycle";
  migrationRunId: string;
  adminAccountId: string;
  orderDomainId: string | null;
  clientDomain: string;
  targetSubdomain: string | null;
  status: MigrationTaskStatus;
  currentStep: string | null;
  steps: MigrationStep[];
  errorMessage: string | null;
  attempts: number;
  nextAttemptAt: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  createdAt: string;
  updatedAt: string;
  adminAccount?: {
    id: string;
    domain: string;
    displayName: string;
    impersonationEmail: string;
    projectName: string | null;
  };
}

export interface Proxy {
  id: string;
  label: string;
  protocol: string;
  host: string;
  port: number;
  username: string | null;
  active: boolean;
  status: string;
  lastError: string | null;
  egressIp: string | null;
  lastUsedAt: string | null;
  hasPassword: boolean;
  pools: number;
  createdAt: string;
  updatedAt: string;
}

export interface MigrationRunDetail {
  id: string;
  label: string;
  projectName: string | null;
  kind: string;
  status: MigrationRunStatus;
  totalTasks: number;
  createdByEmail: string | null;
  createdAt: string;
  updatedAt: string;
  tasks: MigrationTask[];
}
