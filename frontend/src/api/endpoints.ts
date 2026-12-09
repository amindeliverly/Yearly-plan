import { api } from "./client";
import { postAsJob } from "./jobs";
import type {
  AccessFilter,
  AdoptReport,
  PoolAuditSummary,
  PoolCandidate,
  PoolWorkspace,
  AdminAccount,
  AdminAccountRecord,
  AdminUsage,
  AuditLog,
  BulkCancelPreview,
  BulkCancelScope,
  Client,
  DnsCheckResult,
  DomainHealthRow,
  DomainSearchResult,
  Employee,
  LicenseSummary,
  ListResult,
  OrderDomainRecord,
  OrderProgress,
  OrderRow,
  CreateOrderInput,
  OrderProjectRef,
  ProjectRow,
  ProjectDetail,
  ProvisioningJob,
  PoolEvent,
  PoolType,
  SaveLiveReport,
  StaffRole,
  StaffUser,
  SystemDomain,
  DnsAccount,
  DnsAccountInput,
  DnsAccountList,
  DnsAccountPatch,
  DnsLookupResult,
  DnsProviderInfo,
  Subscription,
  MigrationRunSummary,
  MigrationRunDetail,
  MigrationTask,
  Proxy,
  User,
  VerifyAdminResult,
  WorkspaceUsersResult,
} from "./types";

/**
 * Cancels wait for recycled pools that are busy (8 s in all per request on the backend)
 * and then delete users and domains in Google one after another, so a whole-order or
 * project cancel can run for over a minute. Their calls wait longer than the default 30 s,
 * so staff get the backend's real answer (for example a 409 naming the domains that could
 * not be cancelled). In production the console is served through Cloudflare, whose edge
 * gives up on a request after 100 s (and nginx in front of the backend waits 120 s: see
 * frontend/nginx.conf): so the browser gives up at 95 s, and staff read that the cancel
 * may still be running on the server (isTimeoutError) rather than a gateway error.
 */
const CANCEL_TIMEOUT_MS = 95_000;

/** Verify now also creates the domain's waiting users (and may hand a recycled pool over); see CANCEL_TIMEOUT_MS. */
const VERIFY_TIMEOUT_MS = 95_000;

export const auth = {
  me: () => api.get<{ user: User }>("/auth/me").then((r) => r.data.user),
};

export const admins = {
  /** params: status, search, access (AccessFilter), limit (max 2000), offset, orderBy */
  list: (params?: Record<string, string | number> & { access?: AccessFilter }) =>
    api.get<ListResult<AdminAccount>>("/api/admins", { params }).then((r) => r.data),
  /**
   * Every active pool, marked eligible or not for this client (omit clientId for a
   * new client), eligible first. One pool holds one client.
   */
  candidates: (clientId?: string, poolId?: string) =>
    api
      .get<{ items: PoolCandidate[] }>("/api/admins/candidates", {
        params: { ...(clientId ? { clientId } : {}), ...(poolId ? { poolId } : {}) },
      })
      .then((r) => r.data.items),
  get: (id: string) =>
    api.get<AdminAccountRecord>(`/api/admins/${id}`).then((r) => r.data),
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
  /** Verify DWD; on success it also says which pool type the workspace looks like. */
  verify: (impersonationEmail: string) =>
    api.post<VerifyAdminResult>("/api/admins/verify", { impersonationEmail }).then((r) => r.data),
  verifyAndSync: (id: string) =>
    api.post<{ ok: boolean; used?: number; free?: number; total?: number; error?: string }>(
      `/api/admins/${id}/verify-and-sync`,
    ).then((r) => r.data),
  /** Asks Google about every active pool, so it runs as a background job (postAsJob). */
  detectDomain: (domain: string) =>
    postAsJob<{
      domain: string;
      scannedPools: number;
      matches: Array<{ adminId: string; displayName: string; verified: boolean }>;
      errors: Array<{ adminId: string; displayName: string; error: string }>;
    }>("/api/admins/detect-domain", { domain }),
  usage: (id: string) =>
    api.get<AdminUsage>(`/api/admins/${id}/usage`).then((r) => r.data),
  multiUsage: (adminIds: string[]) =>
    api.post<AdminUsage[]>("/api/admins/usage", { adminIds }).then((r) => r.data),
  bulkImport: (csv: string, opts?: { verify?: boolean; autoSync?: boolean }) =>
    postAsJob<{
      total: number;
      created: number;
      /** existing pools whose recoveryEmail was filled in from the sheet */
      updated: number;
      skipped: number;
      failed: number;
      /** new pools whose existing users are being recorded in the background */
      importQueued?: number;
      items: Array<{
        row: number;
        domain: string;
        status: "created" | "updated" | "skipped" | "failed";
        message?: string;
        adminId?: string;
        /** the type a created pool was added as (the row's, or detected); absent from an older API */
        poolType?: PoolType;
      }>;
    }>("/api/admins/bulk-import", {
      csv,
      verify: opts?.verify ?? false,
      autoSync: opts?.autoSync ?? true,
    }),
  events: (id: string) =>
    api.get<{ items: PoolEvent[] }>(`/api/admins/${id}/events`).then((r) => r.data),
  rotatePlaceholder: (id: string) =>
    api
      .post<{ ok: boolean; placeholderEmail?: string | null; alreadyPlaceholder?: boolean }>(
        `/api/admins/${id}/rotate-placeholder`,
      )
      .then((r) => r.data),
};

/** Pool access audit + adopting existing clients into orders. */
export const poolAudit = {
  summary: () => api.get<PoolAuditSummary>("/api/pool-audit/summary").then((r) => r.data),
  /** Queue audits for the given pools, or a scope. Runs in the background (worker). */
  run: (body: { adminIds?: string[]; scope?: "all" | "problems" | "unchecked" }) =>
    api.post<{ queued: number; alreadyQueued: number }>("/api/pool-audit/run", body).then((r) => r.data),
  /** Stored audit for one pool: access status, domains, admins and users. */
  pool: (id: string) => api.get<PoolWorkspace>(`/api/pool-audit/pools/${id}`).then((r) => r.data),
  /** Audit one pool now and return the fresh result. */
  runOne: (id: string) => postAsJob<PoolWorkspace>(`/api/pool-audit/pools/${id}/run`, {}),
  /** Plan (dryRun, default) or create client + order records for audited pools. No Google writes. */
  adopt: (body: { adminIds?: string[]; dryRun?: boolean }) =>
    postAsJob<AdoptReport>("/api/pool-audit/adopt", body),
  /**
   * Read one pool's workspace in Google now and save it as our records: plan
   * (dryRun, the default) or apply. Reads Google only; nothing changes there.
   */
  saveLive: (id: string, dryRun = true) =>
    postAsJob<SaveLiveReport>(`/api/pool-audit/pools/${id}/save-live`, { dryRun }),
};

export const projects = {
  list: (params?: Record<string, string | number>) =>
    api.get<ListResult<ProjectRow>>("/api/projects", { params }).then((r) => r.data),
  // name passed as a query param so spaces/slashes in free-text names are safe.
  get: (name: string) =>
    api.get<ProjectDetail>("/api/projects/detail", { params: { name } }).then((r) => r.data),
  cancel: (projectName: string) =>
    api
      .post<{
        ok: boolean;
        poolsInProject: number;
        domainsCancelled: number;
        poolsNotAvailable?: string[];
        /** domains of legacy pools Google did not remove (the project cancel goes on, as before) */
        notCancelled?: Array<{ domain: string; error: string }>;
        notes?: string[];
      }>(
        "/api/projects/cancel",
        { projectName },
        { timeout: CANCEL_TIMEOUT_MS },
      )
      .then((r) => r.data),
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

export const systemDomains = {
  list: () => api.get<{ items: SystemDomain[] }>("/api/system-domains").then((r) => r.data),
  create: (data: { domain: string; label?: string; notes?: string }) =>
    api.post<SystemDomain>("/api/system-domains", data).then((r) => r.data),
  setActive: (id: string, active: boolean) =>
    api
      .patch<SystemDomain>(`/api/system-domains/${id}/active`, { active })
      .then((r) => r.data),
  remove: (id: string) =>
    api.delete<{ ok: boolean }>(`/api/system-domains/${id}`).then((r) => r.data),
};

export const dnsAccounts = {
  providers: () => api.get<DnsProviderInfo[]>("/api/dns-accounts/providers").then((r) => r.data),
  list: () => api.get<DnsAccountList>("/api/dns-accounts").then((r) => r.data),
  /** The key is tested with the provider first; a failed test is a 400 with the reason. */
  create: (data: DnsAccountInput) => api.post<DnsAccount>("/api/dns-accounts", data).then((r) => r.data),
  update: (id: string, data: DnsAccountPatch) =>
    api.patch<DnsAccount>(`/api/dns-accounts/${id}`, data).then((r) => r.data),
  test: (id: string) => api.post<DnsAccount>(`/api/dns-accounts/${id}/test`).then((r) => r.data),
  /** 409 while order domains that are not cancelled use it: disable it instead. */
  remove: (id: string) => api.delete<{ ok: boolean }>(`/api/dns-accounts/${id}`).then((r) => r.data),
  /** Which accounts hold a domain's zone (asks every active account). */
  lookup: (domain: string) =>
    api.post<DnsLookupResult>("/api/dns-accounts/lookup", { domain }).then((r) => r.data),
};

export const settings = {
  get: () => api.get<Record<string, string>>("/api/settings").then((r) => r.data),
  update: (data: {
    cancel_grace_days?: number | string;
    cloudflare_api_email?: string;
    cloudflare_api_key?: string;
    migration_concurrency?: number | string;
    /** must start with v=DMARC1; {admin} becomes the domain's admin mailbox */
    dmarc_template?: string;
  }) => api.patch<Record<string, string>>("/api/settings", data).then((r) => r.data),
};

export const migrations = {
  list: () => api.get<MigrationRunSummary[]>("/api/migrations").then((r) => r.data),
  get: (id: string) => api.get<MigrationRunDetail>(`/api/migrations/${id}`).then((r) => r.data),
  retryTask: (taskId: string) =>
    api.post<MigrationTask>(`/api/migrations/tasks/${taskId}/retry`).then((r) => r.data),
};

export const proxies = {
  list: () => api.get<{ items: Proxy[] }>("/api/proxies").then((r) => r.data),
  create: (data: Record<string, unknown>) =>
    api.post<Proxy>("/api/proxies", data).then((r) => r.data),
  update: (id: string, data: Record<string, unknown>) =>
    api.patch<Proxy>(`/api/proxies/${id}`, data).then((r) => r.data),
  remove: (id: string) => api.delete<{ ok: boolean }>(`/api/proxies/${id}`).then((r) => r.data),
  /**
   * Add many proxies from pasted text, one per line: host:port, host:port:user:pass,
   * or protocol://user:pass@host:port. Already-added proxies are skipped.
   */
  bulkAdd: (text: string) =>
    postAsJob<{
      created: number;
      skipped: number;
      failed: number;
      items: Array<{ line: number; status: "created" | "skipped" | "failed"; label?: string; message?: string }>;
    }>("/api/proxies/bulk", { text }),
  test: (id: string) =>
    api
      .post<{ ok: boolean; egressIp?: string; error?: string }>(`/api/proxies/${id}/test`)
      .then((r) => r.data),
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
  /** Server-wide billing setup (is Stripe configured?). */
  config: () => api.get<{ stripeConfigured: boolean }>("/api/billing/config").then((r) => r.data),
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
  /** Cancel the order's users and domains in Google, then mark the order deleted. */
  lifecycleDelete: (orderId: string) =>
    api
      .post<{
        ok?: boolean;
        message?: string;
        poolsNotAvailable?: string[];
        notCancelled?: Array<{ domain: string; error: string }>;
        notes?: string[];
      }>(`/api/billing/orders/${orderId}/lifecycle-delete`, undefined, {
        timeout: CANCEL_TIMEOUT_MS,
      })
      .then((r) => r.data),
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

/**
 * POST /api/orders/domains/:id/verify. ok:false: Google could not verify the domain yet
 * (error says why). ok:true: verified, and the domain's waiting users were created; those
 * still waiting (usersHeld: for the pool's hand-over, a seat, or a cancel running on the
 * pool) stay pending, and note says why.
 */
export type VerifyDomainResult =
  | { ok: false; error: string }
  | { ok: true; usersProvisioned: number; usersFailed: number; usersHeld?: number; note?: string };

export const orders = {
  list: (params?: Record<string, string | number>) =>
    api.get<ListResult<OrderRow>>("/api/orders", { params }).then((r) => r.data),
  get: (id: string) =>
    api.get<OrderRow>(`/api/orders/${id}`).then((r) => r.data),
  /**
   * Each domain's steps (its placement, or its cancel): done, running or waiting now (and
   * why), still to come; and the latest activity. live: a step runs or waits, so the order
   * page reads it again every 3 s. An older API answers 404.
   */
  progress: (id: string) =>
    api.get<OrderProgress>(`/api/orders/${id}/progress`).then((r) => r.data),
  /** 400 when a DNS account it names is gone or disabled; 409 when the project holds another client's domain */
  create: (data: CreateOrderInput) =>
    api.post<{ order: OrderRow; jobId: string }>("/api/orders", data).then((r) => r.data),
  search: (domains: string[]) =>
    api.post<DomainSearchResult[]>("/api/orders/search", { domains }).then((r) => r.data),
  retry: (id: string) =>
    api.post<{ jobId: string }>(`/api/orders/${id}/retry`).then((r) => r.data),
  /** Staff confirm an MX conflict: the other mail servers listed are replaced by Google's MX. */
  replaceMx: (orderId: string, domainId: string) =>
    api
      .post<{ records: OrderDomainRecord[] }>(`/api/orders/${orderId}/domains/${domainId}/records/mx/replace`, undefined, {
        timeout: VERIFY_TIMEOUT_MS,
      })
      .then((r) => r.data),
  /** One records pass for the domain now: each record written or checked again. */
  retryRecords: (orderId: string, domainId: string) =>
    api
      .post<{ records: OrderDomainRecord[] }>(`/api/orders/${orderId}/domains/${domainId}/records/retry`, undefined, {
        timeout: VERIFY_TIMEOUT_MS,
      })
      .then((r) => r.data),
  verifyDomain: (domainId: string) =>
    api
      .post<VerifyDomainResult>(`/api/orders/domains/${domainId}/verify`, undefined, {
        timeout: VERIFY_TIMEOUT_MS,
      })
      .then((r) => r.data),
  regenerateToken: (domainId: string) =>
    api.post<{ token: string }>(
      `/api/orders/domains/${domainId}/regenerate-token`,
    ).then((r) => r.data),
  /**
   * notCancelled: domains of legacy pools Google did not remove (the order is cancelled
   * anyway, as before); poolsNotAvailable: recycled pools not offered to new clients yet;
   * notes: what a domain's cancel says (e.g. a domain without a pool: nothing removed in Google).
   */
  /** What a bulk cancel would cancel and leave out (read only). */
  cancelPreview: (scope: BulkCancelScope) =>
    api.post<BulkCancelPreview>("/api/orders/cancel-preview", scope).then((r) => r.data),
  cancelOrder: (id: string) =>
    api
      .post<{
        ok: boolean;
        domainsCancelled: number;
        removedNow?: number;
        queued?: number;
        poolsNotAvailable?: string[];
        notCancelled?: Array<{ domain: string; error: string }>;
        notes?: string[];
      }>(`/api/orders/${id}/cancel`, undefined, { timeout: CANCEL_TIMEOUT_MS })
      .then((r) => r.data),
  /**
   * deferred: a task (a hand-back, or the recycle of a client's own workspace) finishes the cancel.
   * finished: a cancelled domain whose cancel had not finished (Finish cancel) is finished now.
   * note: what staff should know (e.g. a domain without a pool: nothing was removed in Google).
   */
  cancelDomain: (domainId: string) =>
    api
      .post<{
        ok: boolean;
        usersCancelled: number;
        deferred?: boolean;
        migrationTaskId?: string;
        finished?: boolean;
        note?: string;
      }>(`/api/orders/domains/${domainId}/cancel`, undefined, { timeout: CANCEL_TIMEOUT_MS })
      .then((r) => r.data),
  cancelUser: (userId: string) =>
    api
      .post<{ ok: boolean; errors: string[] }>(`/api/orders/users/${userId}/cancel`, undefined, {
        timeout: CANCEL_TIMEOUT_MS,
      })
      .then((r) => r.data),
  latestForClient: (clientId: string) =>
    api
      .get<{
        order: {
          subscriptionType: string;
          costPerSeat: string | null;
          currency: string;
          paymentMethod: "stripe" | "manual";
          platform: string | null;
          /** absent from an older API */
          project?: OrderProjectRef | null;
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
