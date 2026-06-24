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
  adminCount: number;
  totalLicenses: number;
  used: number;
  free: number;
}

export interface ProjectDetail {
  projectName: string;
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

export type OrderUserStatus = "pending" | "active" | "failed" | "deleted";

export interface OrderUserRow {
  id: string;
  email: string;
  emailPrefix: string;
  fullName: string;
  givenName: string | null;
  familyName: string | null;
  status: OrderUserStatus;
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
