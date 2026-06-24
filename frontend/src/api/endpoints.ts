import { api } from "./client";
import type {
  AdminAccount,
  AdminUsage,
  AuditLog,
  Client,
  DnsCheckResult,
  DomainHealthRow,
  DomainSearchResult,
  Employee,
  LicenseSummary,
  ListResult,
  OrderRow,
  ProjectRow,
  ProjectDetail,
  ProvisioningJob,
  StaffRole,
  StaffUser,
  Subscription,
  User,
  WorkspaceUsersResult,
} from "./types";

export const auth = {
  me: () => api.get<{ user: User }>("/auth/me").then((r) => r.data.user),
};

export const admins = {
  list: (params?: Record<string, string | number>) =>
    api.get<ListResult<AdminAccount>>("/api/admins", { params }).then((r) => r.data),
  get: (id: string) =>
    api.get<AdminAccount>(`/api/admins/${id}`).then((r) => r.data),
  // Reveal the stored admin password — backend gates this to admin/super_admin.
  revealPassword: (id: string) =>
    api.get<{ password: string | null }>(`/api/admins/${id}/password`).then((r) => r.data),
  // Live Google Workspace users for an admin pool (real users.list).
  workspaceUsers: (id: string) =>
    api.get<WorkspaceUsersResult>(`/api/admins/${id}/workspace-users`).then((r) => r.data),
  create: (data: Record<string, unknown>) =>
    api.post<AdminAccount>("/api/admins", data).then((r) => r.data),
  update: (id: string, data: Record<string, unknown>) =>
    api.patch<AdminAccount>(`/api/admins/${id}`, data).then((r) => r.data),
  verify: (impersonationEmail: string) =>
    api.post<{
      ok: boolean;
      customerId?: string;
      customerDomain?: string;
      verified?: boolean;
      error?: string;
      hint?: string;
    }>("/api/admins/verify", { impersonationEmail }).then((r) => r.data),
  verifyAndSync: (id: string) =>
    api.post<{ ok: boolean; used?: number; free?: number; total?: number; error?: string }>(
      `/api/admins/${id}/verify-and-sync`,
    ).then((r) => r.data),
  detectDomain: (domain: string) =>
    api.post<{
      domain: string;
      scannedPools: number;
      matches: Array<{ adminId: string; displayName: string; verified: boolean }>;
      errors: Array<{ adminId: string; displayName: string; error: string }>;
    }>("/api/admins/detect-domain", { domain }).then((r) => r.data),
  usage: (id: string) =>
    api.get<AdminUsage>(`/api/admins/${id}/usage`).then((r) => r.data),
  multiUsage: (adminIds: string[]) =>
    api.post<AdminUsage[]>("/api/admins/usage", { adminIds }).then((r) => r.data),
  bulkImport: (csv: string, opts?: { verify?: boolean; autoSync?: boolean }) =>
    api.post<{
      total: number;
      created: number;
      skipped: number;
      failed: number;
      items: Array<{
        row: number;
        domain: string;
        status: "created" | "skipped" | "failed";
        message?: string;
        adminId?: string;
      }>;
    }>("/api/admins/bulk-import", {
      csv,
      verify: opts?.verify ?? false,
      autoSync: opts?.autoSync ?? true,
    }, { timeout: 120_000 }).then((r) => r.data),
};

export const projects = {
  list: (params?: Record<string, string | number>) =>
    api.get<ListResult<ProjectRow>>("/api/projects", { params }).then((r) => r.data),
  // name passed as a query param so spaces/slashes in free-text names are safe.
  get: (name: string) =>
    api.get<ProjectDetail>("/api/projects/detail", { params: { name } }).then((r) => r.data),
};

export const licenses = {
  summary: () =>
    api.get<LicenseSummary>("/api/licenses/summary").then((r) => r.data),
  syncOne: (adminId: string) =>
    api.post(`/api/licenses/admin/${adminId}/sync`).then((r) => r.data),
  syncAll: () =>
    api.post<{ enqueued: number }>("/api/licenses/sync-all").then((r) => r.data),
  history: (adminId: string) =>
    api.get(`/api/licenses/admin/${adminId}/history`).then((r) => r.data),
};

export interface ClientSummary {
  clientId: string;
  totals: {
    totalOrders: number;
    activeOrders: number;
    activeAccounts: number;
    mrr: number;
    currency: string;
  };
  alerts: {
    pendingPayment: number;
    failedPayment: number;
    suspended: number;
  };
}

export const clients = {
  list: (params?: Record<string, string | number>) =>
    api.get<ListResult<Client>>("/api/clients", { params }).then((r) => r.data),
  get: (id: string) =>
    api.get<Client>(`/api/clients/${id}`).then((r) => r.data),
  summary: (id: string) =>
    api.get<ClientSummary>(`/api/clients/${id}/summary`).then((r) => r.data),
  byDomain: (domain: string) =>
    api.get(`/api/clients/by-domain`, { params: { domain } }).then((r) => r.data),
};

export const provisioning = {
  provision: (data: Record<string, unknown>) =>
    api.post<{ jobId: string; selectedAdminId: string }>("/api/provisioning/provision", data).then((r) => r.data),
  deprovision: (data: { domain: string; reason?: string }) =>
    api.post<{
      jobId: string;
      scheduledFor: string;
      client: { id: string; email: string; fullName: string; domain: string };
    }>("/api/provisioning/deprovision", data).then((r) => r.data),
  cancelJob: (jobId: string) =>
    api.post(`/api/provisioning/jobs/${jobId}/cancel`).then((r) => r.data),
  jobs: (params?: Record<string, string | number>) =>
    api.get<ProvisioningJob[]>("/api/provisioning/jobs", { params }).then((r) => r.data),
  job: (id: string) =>
    api.get<ProvisioningJob>(`/api/provisioning/jobs/${id}`).then((r) => r.data),
};

export const transfer = {
  transfer: (data: { clientId: string; targetAdminId: string }) =>
    api.post<{ jobId: string }>("/api/transfer", data).then((r) => r.data),
};

export const subscriptions = {
  list: (params?: Record<string, string | number>) =>
    api.get<ListResult<Subscription>>("/api/subscriptions", { params }).then((r) => r.data),
  renew: (id: string) =>
    api.post<Subscription>(`/api/subscriptions/${id}/renew`).then((r) => r.data),
};

export const domains = {
  listAll: () =>
    api.get<{ items: DomainHealthRow[] }>("/api/domains").then((r) => r.data),
  checkDns: (domainList: string[]) =>
    api.post<{ results: DnsCheckResult[] }>("/api/domains/check-dns", { domains: domainList }).then((r) => r.data),
};

export const staff = {
  list: (params?: { search?: string; role?: StaffRole; active?: boolean }) =>
    api
      .get<{ items: StaffUser[] }>("/api/staff", {
        params: {
          ...(params?.search && { search: params.search }),
          ...(params?.role && { role: params.role }),
          ...(params?.active !== undefined && { active: String(params.active) }),
        },
      })
      .then((r) => r.data),
  get: (id: string) => api.get<StaffUser>(`/api/staff/${id}`).then((r) => r.data),
  create: (data: { email: string; fullName?: string; role: StaffRole }) =>
    api.post<StaffUser>("/api/staff", data).then((r) => r.data),
  update: (
    id: string,
    data: { fullName?: string | null; role?: StaffRole; isActive?: boolean },
  ) => api.patch<StaffUser>(`/api/staff/${id}`, data).then((r) => r.data),
  deactivate: (id: string) =>
    api.delete<StaffUser>(`/api/staff/${id}`).then((r) => r.data),
};

export const employees = {
  list: (params?: { search?: string; active?: boolean }) =>
    api
      .get<{ items: Employee[] }>("/api/employees", {
        params: {
          ...(params?.search && { search: params.search }),
          ...(params?.active !== undefined && { active: String(params.active) }),
        },
      })
      .then((r) => r.data),
  get: (id: string) => api.get<Employee>(`/api/employees/${id}`).then((r) => r.data),
  create: (data: {
    fullName: string;
    email: string;
    phone?: string;
    role?: string;
    joinedAt?: string;
    notes?: string;
  }) => api.post<Employee>("/api/employees", data).then((r) => r.data),
  update: (
    id: string,
    data: {
      fullName?: string;
      email?: string;
      phone?: string | null;
      role?: string | null;
      isActive?: boolean;
      joinedAt?: string | null;
      notes?: string | null;
    },
  ) => api.patch<Employee>(`/api/employees/${id}`, data).then((r) => r.data),
  deactivate: (id: string) =>
    api.post<Employee>(`/api/employees/${id}/deactivate`).then((r) => r.data),
  delete: (id: string) => api.delete(`/api/employees/${id}`).then(() => undefined),
};

export interface OrderBilling {
  orderId: string;
  orderNumber: string;
  paymentMethod: "stripe" | "manual";
  totalSeats: number;
  costPerSeat: string | null;
  currency: string;
  totalAmount: number | null;
  billingCycle: "monthly" | "yearly";
  manualPaymentGateway: "bank" | "wise" | "others" | null;
  manualBillingInfo: string | null;
  manuallyPaid: boolean;
  manuallyPaidAt: string | null;
  suspendedAt: string | null;
  scheduledSuspendAt: string | null;
  scheduledDeleteAt: string | null;
  stripeConfigured: boolean;
  stripe: {
    stripeCustomerId: string | null;
    stripePaymentLinkUrl: string | null;
    stripeSubscriptionId: string | null;
    status: "pending" | "paid" | "past_due" | "failed" | "cancelled" | "refunded";
    lastPaidAt: string | null;
    lastFailedAt: string | null;
    failureReason: string | null;
  } | null;
}

export const billing = {
  get: (orderId: string) =>
    api.get<OrderBilling>(`/api/billing/orders/${orderId}`).then((r) => r.data),
  createStripeLink: (orderId: string) =>
    api
      .post<{ stripePaymentLinkUrl: string }>(
        `/api/billing/orders/${orderId}/stripe/payment-link`,
      )
      .then((r) => r.data),
  markManuallyPaid: (orderId: string, manuallyPaid: boolean) =>
    api
      .post(`/api/billing/orders/${orderId}/manual/paid`, { manuallyPaid })
      .then((r) => r.data),
  suspend: (orderId: string) =>
    api.post(`/api/billing/orders/${orderId}/suspend`).then((r) => r.data),
  reactivate: (orderId: string) =>
    api.post(`/api/billing/orders/${orderId}/reactivate`).then((r) => r.data),
  lifecycleDelete: (orderId: string) =>
    api.post(`/api/billing/orders/${orderId}/lifecycle-delete`).then((r) => r.data),
  dashboardCounts: () =>
    api
      .get<{ pendingBills: number; failedPayments: number; suspendedAccounts: number }>(
        "/api/billing/dashboard/counts",
      )
      .then((r) => r.data),
  pendingBills: () =>
    api.get<{ items: OrderRow[] }>("/api/billing/dashboard/pending-bills").then((r) => r.data),
  failedPayments: () =>
    api.get<{ items: OrderRow[] }>("/api/billing/dashboard/failed-payments").then((r) => r.data),
  suspended: () =>
    api.get<{ items: OrderRow[] }>("/api/billing/dashboard/suspended").then((r) => r.data),
};

export const audit = {
  list: (params?: Record<string, string | number>) =>
    api.get<ListResult<AuditLog>>("/api/audit", { params }).then((r) => r.data),
};

export const orders = {
  list: (params?: Record<string, string | number>) =>
    api.get<ListResult<OrderRow>>("/api/orders", { params }).then((r) => r.data),
  get: (id: string) =>
    api.get<OrderRow>(`/api/orders/${id}`).then((r) => r.data),
  create: (data: Record<string, unknown>) =>
    api.post<{ order: OrderRow; jobId: string }>("/api/orders", data).then((r) => r.data),
  search: (domains: string[]) =>
    api.post<DomainSearchResult[]>("/api/orders/search", { domains }).then((r) => r.data),
  retry: (id: string) =>
    api.post<{ jobId: string }>(`/api/orders/${id}/retry`).then((r) => r.data),
  verifyDomain: (domainId: string) =>
    api.post<{ ok: boolean; error?: string }>(
      `/api/orders/domains/${domainId}/verify`,
    ).then((r) => r.data),
  regenerateToken: (domainId: string) =>
    api.post<{ token: string }>(
      `/api/orders/domains/${domainId}/regenerate-token`,
    ).then((r) => r.data),
  cancelOrder: (id: string) =>
    api.post<{ ok: boolean; domainsCancelled: number }>(
      `/api/orders/${id}/cancel`,
    ).then((r) => r.data),
  cancelDomain: (domainId: string) =>
    api.post<{ ok: boolean; usersCancelled: number }>(
      `/api/orders/domains/${domainId}/cancel`,
    ).then((r) => r.data),
  cancelUser: (userId: string) =>
    api.post<{ ok: boolean; errors: string[] }>(
      `/api/orders/users/${userId}/cancel`,
    ).then((r) => r.data),
  latestForClient: (clientId: string) =>
    api
      .get<{
        order: {
          subscriptionType: string;
          costPerSeat: string | null;
          currency: string;
          paymentMethod: "stripe" | "manual";
          platform: string | null;
        } | null;
      }>(`/api/orders/latest-for-client/${clientId}`)
      .then((r) => r.data),
  update: (id: string, data: Record<string, unknown>) =>
    api.patch<OrderRow>(`/api/orders/${id}`, data).then((r) => r.data),
};

export const adminMutations = {
  decommission: (id: string, force = false) =>
    api.post<{ ok: boolean; activeOrderDomains: number; message: string }>(
      `/api/admins/${id}/decommission`,
      { force },
    ).then((r) => r.data),
  hardDelete: (id: string) =>
    api.delete<{ ok: boolean; reason?: string; totalDomains?: number; totalUsers?: number }>(
      `/api/admins/${id}`,
    ).then((r) => r.data),
};

export const clientMutations = {
  softDelete: (id: string, force = false) =>
    api.delete<{ ok: boolean; activeOrders: number; activeUsers: number; message: string }>(
      `/api/clients/${id}`,
      { data: { force } },
    ).then((r) => r.data),
};
