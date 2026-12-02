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
  /** users in Google other than our operator admin */
  workspace_user_count?: number | null;
  /** super-admins in Google other than our operator admin */
  workspace_admin_count?: number | null;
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
  /** our own operator admin (the account the system acts as) */
  isOperator: boolean;
  suspended: boolean;
  orgUnitPath: string | null;
  googleCreatedAt: string | null;
  lastLoginAt: string | null;
  auditedAt: string;
}

export interface PoolWorkspace {
  id: string;
  displayName: string;
  impersonationEmail: string;
  accessStatus: AccessStatus | null;
  accessCheckedAt: string | null;
  accessError: string | null;
  workspaceUserCount: number | null;
  workspaceAdminCount: number | null;
  workspaceDomains: Array<{ domain: string; isPrimary: boolean; verified: boolean }>;
  /** from the last successful audit; kept when a later audit fails */
  users: PoolWorkspaceUserRow[];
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
  lastLoginTime: string | null;
  creationTime: string | null;
}

export interface WorkspaceUsersResult {
  ok: true;
  total: number;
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

export type OrderDomainStatus =
  | "pending_provision"
  | "provisioning"
  | "active"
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
   * Is the domain's zone in the Cloudflare account saved in Settings? The recycle
   * publishes each pool's sub-domain verification record through that account.
   */
  cloudflare?:
    | { state: "active"; zoneName: string }
    | { state: "pending"; zoneName: string; zoneStatus: string }
    | { state: "missing" }
    | { state: "not_configured" }
    | { state: "error"; error: string };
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
  adminAccount: {
    id: string;
    displayName: string;
    domain: string;
    impersonationEmail?: string;
  } | null;
  users: OrderUserRow[];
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

// ── Migrations (primary-domain recycle) ──────────────────────────────────────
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
