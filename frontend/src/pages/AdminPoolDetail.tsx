import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useParams } from "react-router-dom";
import { admins, poolAudit } from "../api/endpoints";
import { usePermission } from "../hooks/usePermission";
import StatCard from "../components/StatCard";
import Chip, { type ChipTone } from "../components/Chip";
import type {
  AccessStatus,
  DomainVerifyStatus,
  OrderDomainStatus,
  OrderUserStatus,
  PoolWorkspace,
} from "../api/types";

const DOMAIN_BADGE: Record<OrderDomainStatus, string> = {
  pending_provision: "bg-bg-muted text-text-secondary border-border-base",
  provisioning: "bg-info-bg text-status-pending-text border-info/20",
  active: "bg-success-bg text-status-active-text border-success/20",
  failed: "bg-danger-bg text-status-failed-text border-danger/20",
  cancelled: "bg-bg-muted text-text-muted border-border-base",
};
const USER_BADGE: Record<OrderUserStatus, string> = {
  pending: "bg-bg-muted text-text-secondary border-border-base",
  active: "bg-success-bg text-status-active-text border-success/20",
  failed: "bg-danger-bg text-status-failed-text border-danger/20",
  deleted: "bg-bg-muted text-text-muted border-border-base",
};
const VERIFY_BADGE: Record<DomainVerifyStatus, string> = {
  unverified: "bg-bg-muted text-text-secondary border-border-base",
  pending_dns: "bg-warning-bg text-status-warning-text border-warning/20",
  verifying: "bg-info-bg text-status-pending-text border-info/20",
  verified: "bg-success-bg text-status-active-text border-success/20",
  failed: "bg-danger-bg text-status-failed-text border-danger/20",
};

/** Plain label, chip and one-line meaning per access status ("unchecked" = null). */
const ACCESS: Record<
  AccessStatus | "unchecked",
  { label: string; tone: ChipTone; icon: string; meaning: string }
> = {
  ok: {
    label: "Working",
    tone: "success",
    icon: "check_circle",
    meaning: "The stored admin works, so the system can act in this workspace.",
  },
  admin_missing: {
    label: "Admin missing",
    tone: "danger",
    icon: "person_off",
    meaning:
      "Google no longer knows the stored admin. It was deleted or renamed, or the workspace is gone.",
  },
  dwd_missing: {
    label: "No API access",
    tone: "danger",
    icon: "key_off",
    meaning: "The workspace never gave our service account its API scopes.",
  },
  not_admin: {
    label: "Not an admin",
    tone: "danger",
    icon: "remove_moderator",
    meaning: "The stored account exists but is not an admin.",
  },
  suspended: {
    label: "Suspended",
    tone: "danger",
    icon: "block",
    meaning: "The stored admin or the whole workspace is suspended.",
  },
  error: {
    label: "Check failed",
    tone: "warning",
    icon: "error",
    meaning: "The check failed for another reason, such as network or quota. Try again.",
  },
  unchecked: {
    label: "Not checked",
    tone: "dimmed",
    icon: "help",
    meaning: "This pool has not been checked yet.",
  },
};

/** Query key of a pool's stored audit. The Sync button refreshes it too (a sync re-checks access). */
const auditKey = (poolId: string | undefined) => ["pool-audit", "pool", poolId] as const;

type Tab = "active" | "cancelled" | "all";
type View = "domains" | "users" | "workspace";

export default function AdminPoolDetail() {
  const { id } = useParams<{ id: string }>();
  const qc = useQueryClient();
  const [tab, setTab] = useState<Tab>("active");
  const [view, setView] = useState<View>("domains");

  const usage = useQuery({
    queryKey: ["admin-usage", id],
    queryFn: () => admins.usage(id!),
  });
  // Real Google Workspace users — fetched lazily only when that tab is opened.
  const workspace = useQuery({
    queryKey: ["admin-workspace-users", id],
    queryFn: () => admins.workspaceUsers(id!),
    enabled: view === "workspace",
    retry: false,
  });
  const sync = useMutation({
    mutationFn: () => admins.verifyAndSync(id!),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["admin-usage", id] }),
    // A sync also records whether the stored admin still works (pass or fail).
    onSettled: () => qc.invalidateQueries({ queryKey: auditKey(id) }),
  });

  // Password reveal — admin + super_admin only (backend also enforces this).
  const perm = usePermission();
  const [revealed, setRevealed] = useState<string | null>(null);
  const reveal = useMutation({
    mutationFn: () => admins.revealPassword(id!),
    onSuccess: (data) => setRevealed(data.password ?? "(no password saved)"),
  });

  const events = useQuery({
    queryKey: ["admin-events", id],
    queryFn: () => admins.events(id!),
  });
  const rotate = useMutation({
    mutationFn: () => admins.rotatePlaceholder(id!),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["admin-usage", id] });
      qc.invalidateQueries({ queryKey: ["admin-events", id] });
    },
  });

  if (usage.isLoading) return <div className="text-text-muted">Loading...</div>;
  if (!usage.data) return <div className="text-text-muted">Not found</div>;
  const u = usage.data;

  const filteredDomains =
    tab === "active"
      ? u.domains.filter((d) => d.status !== "cancelled")
      : tab === "cancelled"
        ? u.domains.filter((d) => d.status === "cancelled")
        : u.domains;

  const filteredUsers =
    tab === "active"
      ? u.users.filter((x) => x.status !== "deleted")
      : tab === "cancelled"
        ? u.users.filter((x) => x.status === "deleted")
        : u.users;

  return (
    <div className="flex flex-col gap-lg">
      <Link
        to="/admin-pools"
        className="text-caption text-text-secondary hover:text-brand-primary inline-flex items-center gap-1 w-fit"
      >
        <span className="material-symbols-outlined text-[16px]">arrow_back</span>
        Back to admin pools
      </Link>

      <div className="flex items-end justify-between">
        <div>
          <h1 className="text-display font-display text-text-primary tracking-tight">
            {u.admin.displayName}
          </h1>
          <p className="text-body text-text-secondary mt-1">
            <span className="font-mono">{u.admin.domain}</span> · {u.admin.primaryEmail}
            {u.admin.skuId && <span className="text-text-muted"> · SKU {u.admin.skuId}</span>}
          </p>
          <div className="flex flex-wrap items-center gap-x-md gap-y-1 mt-2 text-caption text-text-muted">
            {u.admin.projectName && (
              <span>
                Project: <span className="text-text-secondary">{u.admin.projectName}</span>
              </span>
            )}
            {u.admin.projectSheet && (
              <a
                href={u.admin.projectSheet}
                target="_blank"
                rel="noopener noreferrer"
                className="text-brand-primary hover:underline inline-flex items-center gap-1"
              >
                Project sheet
                <span className="material-symbols-outlined text-[14px]">open_in_new</span>
              </a>
            )}
            {u.admin.provider && (
              <span>
                Provider: <span className="text-text-secondary">{u.admin.provider}</span>
              </span>
            )}
            {u.admin.adminCreatedAt && (
              <span>
                Created:{" "}
                <span className="text-text-secondary">
                  {new Date(u.admin.adminCreatedAt).toLocaleDateString()}
                </span>
              </span>
            )}
            {perm.isAdmin && (
              <span className="inline-flex items-center gap-1">
                Password:{" "}
                {revealed !== null ? (
                  <code className="font-mono text-text-primary bg-bg-muted px-1.5 py-0.5 rounded select-all">
                    {revealed}
                  </code>
                ) : (
                  <button
                    type="button"
                    onClick={() => reveal.mutate()}
                    disabled={reveal.isPending}
                    className="text-brand-primary hover:underline inline-flex items-center gap-1 disabled:opacity-50"
                  >
                    <span className="material-symbols-outlined text-[14px]">visibility</span>
                    {reveal.isPending ? "Revealing…" : "Reveal"}
                  </button>
                )}
              </span>
            )}
          </div>
        </div>
        <div className="flex gap-sm">
          <button className="btn-secondary" onClick={() => sync.mutate()} disabled={sync.isPending}>
            <span className={`material-symbols-outlined text-[18px] ${sync.isPending ? "spinner" : ""}`}>
              sync
            </span>
            {sync.isPending ? "Syncing..." : "Sync now"}
          </button>
          <Link to={`/admin-pools/${u.admin.id}/edit`} className="btn-secondary">
            <span className="material-symbols-outlined text-[18px]">edit</span>
            Edit
          </Link>
          {perm.isAdmin && (
            <button
              className="btn-secondary"
              onClick={() => rotate.mutate()}
              disabled={rotate.isPending}
              title="Create a placeholder super-admin and mark this pool available for reuse"
            >
              <span
                className={`material-symbols-outlined text-[18px] ${rotate.isPending ? "spinner" : ""}`}
              >
                autorenew
              </span>
              {rotate.isPending ? "Resetting..." : "Reset to available"}
            </button>
          )}
        </div>
      </div>

      <div className="grid grid-cols-2 md:grid-cols-4 gap-sm">
        <StatCard label="Active Domains" value={u.stats.activeDomains} tone="success" icon="language" />
        <StatCard label="Active Users" value={u.stats.activeUsers} tone="success" icon="group" />
        <StatCard label="Cancelled Domains" value={u.stats.cancelledDomains} tone="neutral" icon="domain_disabled" />
        <StatCard label="Cancelled Users" value={u.stats.cancelledUsers} tone="neutral" icon="person_off" />
        <StatCard label="Total Licenses" value={u.admin.totalLicenses} tone="brand" icon="confirmation_number" />
        <StatCard label="Used Right Now" value={u.stats.activeUsers} tone="info" icon="bolt" />
        <StatCard
          label="Free"
          value={u.admin.totalLicenses - u.stats.activeUsers}
          tone={u.admin.totalLicenses - u.stats.activeUsers <= 2 ? "danger" : "success"}
          icon="event_available"
        />
        <StatCard label="Unique Clients" value={u.stats.uniqueClientsActive} tone="brand" icon="badge" />
      </div>

      {/* Stored result of the last Google Workspace audit (the "Workspace users
          (live)" tab below reads Google directly instead). */}
      <PoolAuditCard
        poolId={u.admin.id}
        canRun={perm.isSupport}
        pool={{ active: u.admin.status === "active", activeDomains: u.stats.activeDomains }}
      />

      {/* Life Journey — the pool's timeline: clients taken on, admins granted,
          rotations to placeholder, reclaims. */}
      <div className="bg-bg-surface border border-border-base rounded-xl shadow-sm overflow-hidden">
        <div className="px-md py-sm border-b border-border-base flex items-center gap-2">
          <span className="material-symbols-outlined text-[18px] text-text-secondary">timeline</span>
          <span className="text-label text-text-secondary font-medium">Life Journey</span>
        </div>
        <div className="p-md">
          {(events.data?.items.length ?? 0) === 0 ? (
            <div className="text-caption text-text-muted">No lifecycle events recorded yet.</div>
          ) : (
            <ol className="relative border-l border-border-base ml-2">
              {events.data!.items.map((ev) => (
                <li key={ev.id} className="ml-4 pb-md last:pb-0 relative">
                  <span className="absolute -left-[21px] top-1 w-2.5 h-2.5 rounded-full bg-brand-primary ring-2 ring-bg-surface" />
                  <div className="flex items-center gap-2 flex-wrap">
                    <span className="text-label font-medium text-text-primary capitalize">
                      {ev.eventType.replace(/_/g, " ")}
                    </span>
                    {ev.clientLabel && (
                      <span className="font-mono text-caption text-text-secondary">
                        {ev.clientLabel}
                      </span>
                    )}
                    <span className="text-caption text-text-muted">
                      {new Date(ev.createdAt).toLocaleString()}
                    </span>
                  </div>
                  {ev.adminEmail && (
                    <div className="text-caption text-text-muted">
                      admin: <span className="font-mono">{ev.adminEmail}</span>
                    </div>
                  )}
                  {ev.detail && (
                    <div className="text-caption text-text-secondary mt-0.5">{ev.detail}</div>
                  )}
                </li>
              ))}
            </ol>
          )}
        </div>
      </div>

      <div className="bg-bg-surface border border-border-base rounded-xl shadow-sm overflow-hidden">
        <div className="px-md py-sm border-b border-border-base flex gap-sm">
          <TabBtn
            label={`Active (${u.stats.activeDomains}/${u.stats.activeUsers})`}
            active={tab === "active"}
            onClick={() => setTab("active")}
          />
          <TabBtn
            label={`Cancelled (${u.stats.cancelledDomains}/${u.stats.cancelledUsers})`}
            active={tab === "cancelled"}
            onClick={() => setTab("cancelled")}
          />
          <TabBtn
            label={`All (${u.stats.totalDomainsEver}/${u.stats.totalUsersEver})`}
            active={tab === "all"}
            onClick={() => setTab("all")}
          />
          <div className="ml-auto flex gap-sm">
            <TabBtn
              label="Domains"
              active={view === "domains"}
              onClick={() => setView("domains")}
            />
            <TabBtn
              label="Order users"
              active={view === "users"}
              onClick={() => setView("users")}
            />
            <TabBtn
              label="Workspace users (live)"
              active={view === "workspace"}
              onClick={() => setView("workspace")}
            />
          </div>
        </div>

        {view === "domains" ? (
          <DomainsTable rows={filteredDomains} />
        ) : view === "users" ? (
          <UsersTable rows={filteredUsers} />
        ) : (
          <WorkspaceLive />
        )}
      </div>
    </div>
  );

  function DomainsTable({ rows }: { rows: typeof u.domains }) {
    if (rows.length === 0) {
      return <div className="py-xl text-center text-text-muted">No domains.</div>;
    }
    return (
      <div className="overflow-x-auto">
        <table className="w-full text-left border-collapse dense-table">
          <thead className="bg-bg-muted text-label text-text-secondary">
            <tr>
              <th className="px-md py-sm font-medium">Domain</th>
              <th className="px-md py-sm font-medium">Client</th>
              <th className="px-md py-sm font-medium">Order</th>
              <th className="px-md py-sm font-medium">Users</th>
              <th className="px-md py-sm font-medium">Status</th>
              <th className="px-md py-sm font-medium">Verify</th>
              <th className="px-md py-sm font-medium">Added</th>
              <th className="px-md py-sm font-medium">Removed</th>
              <th className="px-md py-sm font-medium">Duration</th>
            </tr>
          </thead>
          <tbody className="text-body text-text-primary divide-y divide-border-base">
            {rows.map((d) => (
              <tr key={d.id} className="hover:bg-bg-app transition-colors">
                <td className="px-md py-sm font-mono text-caption">{d.domain}</td>
                <td className="px-md py-sm">
                  <Link
                    to={`/clients/${d.order.client.id}`}
                    className="text-brand-primary hover:text-brand-primary-hover hover:underline"
                  >
                    {d.order.client.fullName}
                  </Link>
                  <div className="text-caption text-text-muted">{d.order.client.email}</div>
                </td>
                <td className="px-md py-sm">
                  <Link
                    to={`/orders/${d.order.id}`}
                    className="font-mono text-caption text-brand-primary hover:text-brand-primary-hover hover:underline"
                  >
                    {d.order.orderNumber}
                  </Link>
                </td>
                <td className="px-md py-sm text-caption">
                  {d.activeUserCount}/{d.userCount}
                </td>
                <td className="px-md py-sm">
                  <span
                    className={`inline-flex items-center px-2 py-0.5 rounded text-caption border ${DOMAIN_BADGE[d.status]}`}
                  >
                    {d.status}
                  </span>
                </td>
                <td className="px-md py-sm">
                  <span
                    className={`inline-flex items-center px-2 py-0.5 rounded text-caption border ${VERIFY_BADGE[d.verificationStatus]}`}
                  >
                    {d.verificationStatus}
                  </span>
                </td>
                <td className="px-md py-sm text-caption text-text-muted">
                  {d.addedAt && new Date(d.addedAt).toLocaleDateString()}
                </td>
                <td className="px-md py-sm text-caption text-text-muted">
                  {d.removedAt && new Date(d.removedAt).toLocaleDateString()}
                </td>
                <td className="px-md py-sm text-caption">
                  {d.durationDays !== null ? `${d.durationDays}d` : "—"}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    );
  }

  function UsersTable({ rows }: { rows: typeof u.users }) {
    if (rows.length === 0) {
      return <div className="py-xl text-center text-text-muted">No users.</div>;
    }
    return (
      <div className="overflow-x-auto">
        <table className="w-full text-left border-collapse dense-table">
          <thead className="bg-bg-muted text-label text-text-secondary">
            <tr>
              <th className="px-md py-sm font-medium">Email</th>
              <th className="px-md py-sm font-medium">Name</th>
              <th className="px-md py-sm font-medium">Domain</th>
              <th className="px-md py-sm font-medium">Client</th>
              <th className="px-md py-sm font-medium">Order</th>
              <th className="px-md py-sm font-medium">Status</th>
              <th className="px-md py-sm font-medium">Provisioned</th>
              <th className="px-md py-sm font-medium">Deleted</th>
              <th className="px-md py-sm font-medium">Duration</th>
            </tr>
          </thead>
          <tbody className="text-body text-text-primary divide-y divide-border-base">
            {rows.map((x) => (
              <tr key={x.id} className="hover:bg-bg-app transition-colors">
                <td className="px-md py-sm font-mono text-caption">{x.email}</td>
                <td className="px-md py-sm text-caption">{x.fullName}</td>
                <td className="px-md py-sm font-mono text-caption text-text-secondary">{x.domain}</td>
                <td className="px-md py-sm">
                  <Link
                    to={`/clients/${x.order.client.id}`}
                    className="text-brand-primary hover:text-brand-primary-hover hover:underline"
                  >
                    {x.order.client.fullName}
                  </Link>
                </td>
                <td className="px-md py-sm">
                  <Link
                    to={`/orders/${x.order.id}`}
                    className="font-mono text-caption text-brand-primary hover:text-brand-primary-hover hover:underline"
                  >
                    {x.order.orderNumber}
                  </Link>
                </td>
                <td className="px-md py-sm">
                  <span
                    className={`inline-flex items-center px-2 py-0.5 rounded text-caption border ${USER_BADGE[x.status]}`}
                  >
                    {x.status}
                  </span>
                </td>
                <td className="px-md py-sm text-caption text-text-muted">
                  {x.provisionedAt && new Date(x.provisionedAt).toLocaleDateString()}
                </td>
                <td className="px-md py-sm text-caption text-text-muted">
                  {x.deletedAt && new Date(x.deletedAt).toLocaleDateString()}
                </td>
                <td className="px-md py-sm text-caption">
                  {x.durationDays !== null ? `${x.durationDays}d` : "—"}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    );
  }

  function WorkspaceLive() {
    if (workspace.isLoading) {
      return (
        <div className="py-lg text-center text-text-muted">Loading live users from Google…</div>
      );
    }
    if (workspace.error) {
      const data = (workspace.error as { response?: { data?: { error?: string; hint?: string } } })
        .response?.data;
      return (
        <div className="bg-danger-bg border border-danger/20 text-status-failed-text p-md rounded-lg m-md">
          <div className="font-medium">{data?.error ?? "Could not fetch Workspace users."}</div>
          {data?.hint && <div className="text-caption mt-1 opacity-80">{data.hint}</div>}
        </div>
      );
    }
    const d = workspace.data;
    if (!d) return null;
    return (
      <div>
        <div className="px-md py-sm border-b border-border-base text-body text-text-secondary">
          <span className="font-semibold text-text-primary">{d.total}</span> of{" "}
          <span className="font-semibold text-text-primary">{d.totalLicenses}</span> licenses actually
          used · <span className="text-status-active-text font-medium">{d.free} free</span>
          <span className="text-caption text-text-muted"> · live from Google, not saved</span>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse dense-table">
            <thead className="bg-bg-muted text-label text-text-secondary">
              <tr>
                <th className="px-md py-sm font-medium">Email</th>
                <th className="px-md py-sm font-medium">Name</th>
                <th className="px-md py-sm font-medium">Role</th>
                <th className="px-md py-sm font-medium">Status</th>
                <th className="px-md py-sm font-medium">Last login</th>
                <th className="px-md py-sm font-medium">Created</th>
              </tr>
            </thead>
            <tbody className="text-body text-text-primary divide-y divide-border-base">
              {d.users.map((wu) => (
                <tr key={wu.primaryEmail} className="hover:bg-bg-app">
                  <td className="px-md py-sm font-mono text-[13px]">{wu.primaryEmail}</td>
                  <td className="px-md py-sm">{wu.fullName ?? "—"}</td>
                  <td className="px-md py-sm">
                    {wu.isAdmin ? (
                      <Chip tone="brand">admin</Chip>
                    ) : (
                      <span className="text-text-muted">—</span>
                    )}
                  </td>
                  <td className="px-md py-sm">
                    <Chip tone={wu.suspended ? "danger" : "success"}>
                      {wu.suspended ? "suspended" : "active"}
                    </Chip>
                  </td>
                  <td className="px-md py-sm text-caption text-text-muted">
                    {wu.lastLoginTime && !wu.lastLoginTime.startsWith("1970")
                      ? new Date(wu.lastLoginTime).toLocaleDateString()
                      : "never"}
                  </td>
                  <td className="px-md py-sm text-caption text-text-muted">
                    {wu.creationTime ? new Date(wu.creationTime).toLocaleDateString() : "—"}
                  </td>
                </tr>
              ))}
              {d.users.length === 0 && (
                <tr>
                  <td colSpan={6} className="px-md py-lg text-center text-text-muted">
                    No users in this workspace.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>
    );
  }
}

function TabBtn({
  label,
  active,
  onClick,
}: {
  label: string;
  active: boolean;
  onClick: () => void;
}) {
  return (
    <button
      onClick={onClick}
      className={`px-sm py-sm text-label font-medium border-b-2 transition ${
        active
          ? "border-brand-primary text-brand-primary"
          : "border-transparent text-text-muted hover:text-text-primary"
      }`}
    >
      {label}
    </button>
  );
}

// ── Google Workspace audit ───────────────────────────────────────────────────

type PoolFacts = { active: boolean; activeDomains: number };
type ApiErr = {
  code?: string;
  message?: string;
  response?: { data?: { message?: string; error?: string } };
};

function apiError(err: unknown): string {
  const e = err as ApiErr | null;
  return e?.response?.data?.message ?? e?.response?.data?.error ?? e?.message ?? "Unknown error";
}

function isTimeout(err: unknown): boolean {
  const code = (err as ApiErr | null)?.code;
  return code === "ECONNABORTED" || code === "ETIMEDOUT";
}

function relativeTime(iso: string): string {
  const minutes = Math.floor((Date.now() - new Date(iso).getTime()) / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} hr ago`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days} day${days > 1 ? "s" : ""} ago`;
  return new Date(iso).toLocaleDateString();
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/**
 * Why this pool is or is not offered to new clients. Follows the backend's rules
 * (one pool holds one client; new clients only go into empty, working pools); the
 * backend stays the final word when an order is placed.
 */
function newClientNote(ws: PoolWorkspace, pool: PoolFacts): { ok: boolean; text: string } {
  if (!pool.active) return { ok: false, text: "Not offered to new clients: this pool is not active." };
  if (ws.accessStatus === null) {
    return { ok: false, text: "Not offered to new clients until the pool has been checked." };
  }
  if (ws.accessStatus === "error") {
    return { ok: false, text: "Not offered to new clients until a check works." };
  }
  if (ws.accessStatus !== "ok") {
    return { ok: false, text: "Not offered to new clients: the system cannot act in this workspace." };
  }
  if (pool.activeDomains > 0) {
    return {
      ok: false,
      text: "Holds a client already. One pool holds one client, so only that client can add to it.",
    };
  }
  if (ws.workspaceUserCount === null) {
    return { ok: false, text: "Not offered to new clients until an audit counts its users." };
  }
  if (ws.workspaceUserCount > 0) {
    return {
      ok: false,
      text: `Not offered to new clients: ${plural(ws.workspaceUserCount, "user")} besides our admin. New clients only go into empty pools.`,
    };
  }
  return { ok: true, text: "Empty and working, so a new client can be placed here." };
}

/**
 * The stored result of the last Google Workspace audit: access status, domains,
 * admins and users. Domains and users stay visible when a later check fails.
 */
function PoolAuditCard({
  poolId,
  canRun,
  pool,
}: {
  poolId: string;
  canRun: boolean;
  pool: PoolFacts;
}) {
  const qc = useQueryClient();
  const audit = useQuery({
    queryKey: auditKey(poolId),
    queryFn: () => poolAudit.pool(poolId),
  });
  const run = useMutation({
    mutationFn: () => poolAudit.runOne(poolId),
    onSuccess: (fresh) => {
      qc.setQueryData(auditKey(poolId), fresh);
      // The journal may have an "access lost / restored" entry now, and pool lists
      // and audit summaries show this pool's access status.
      qc.invalidateQueries({ queryKey: ["admin-events", poolId] });
      qc.invalidateQueries({
        predicate: ({ queryKey: [root, sub] }) =>
          root === "admin-pools" ||
          root === "admins" ||
          (typeof root === "string" && root.startsWith("pool-audit") && sub !== "pool"),
      });
    },
  });

  const ws = audit.data;
  const neverChecked = !!ws && ws.accessStatus === null && ws.users.length === 0;

  const runButton = (primary: boolean) => (
    <button
      type="button"
      className={primary ? "btn-primary" : "btn-secondary text-caption"}
      onClick={() => run.mutate()}
      disabled={run.isPending}
    >
      <span
        className={`material-symbols-outlined ${primary ? "text-[18px]" : "text-[16px]"} ${
          run.isPending ? "spinner" : ""
        }`}
      >
        {run.isPending ? "progress_activity" : "fact_check"}
      </span>
      {run.isPending ? "Auditing…" : "Run audit now"}
    </button>
  );

  return (
    <div className="bg-bg-surface border border-border-base rounded-xl shadow-sm overflow-hidden">
      <div className="px-md py-sm border-b border-border-base flex flex-wrap items-center gap-x-sm gap-y-1">
        <span className="material-symbols-outlined text-[18px] text-text-secondary">fact_check</span>
        <span className="text-label text-text-secondary font-medium">Google Workspace audit</span>
        <span className="text-caption text-text-muted">
          Saved result of the last audit. Domains and users stay here even if a later check fails.
        </span>
        {canRun && !audit.isLoading && !neverChecked && (
          <div className="ml-auto">{runButton(false)}</div>
        )}
      </div>

      {run.isPending && (
        <div className="px-md py-1.5 border-b border-info/20 bg-info-bg text-status-pending-text text-caption flex items-center gap-1">
          <span className="material-symbols-outlined text-[16px]">hourglass_top</span>
          Checking this workspace in Google. This can take up to a minute.
        </div>
      )}
      {run.isError && (
        <div className="mx-md mt-md bg-danger-bg border border-danger/20 text-status-failed-text text-body p-sm rounded-lg">
          {isTimeout(run.error)
            ? "The audit is taking longer than usual. It may still finish, so reload this page in a minute."
            : `The audit could not run: ${apiError(run.error)}`}
        </div>
      )}

      {audit.isLoading ? (
        <div className="p-md text-caption text-text-muted">Loading the saved audit…</div>
      ) : !ws ? (
        <div className="m-md bg-danger-bg border border-danger/20 text-status-failed-text text-body p-sm rounded-lg">
          Could not load the saved audit: {apiError(audit.error)}
        </div>
      ) : neverChecked ? (
        <div className="py-xl px-md flex flex-col items-center text-center gap-xs">
          <span className="material-symbols-outlined text-[40px] text-text-muted">fact_check</span>
          <div className="text-h3 text-text-primary">Not audited yet</div>
          <p className="text-body text-text-secondary max-w-xl">
            This pool has never been checked. An audit checks that the stored admin still works in
            this Google Workspace, then saves its domains, admins and users here.
          </p>
          {canRun ? (
            <div className="mt-xs">{runButton(true)}</div>
          ) : (
            <p className="text-caption text-text-muted">
              You need the support role or higher to run an audit.
            </p>
          )}
        </div>
      ) : (
        <AuditDetails ws={ws} pool={pool} />
      )}
    </div>
  );
}

function AuditDetails({ ws, pool }: { ws: PoolWorkspace; pool: PoolFacts }) {
  const [filter, setFilter] = useState("");

  const meta = ACCESS[ws.accessStatus ?? "unchecked"] ?? {
    label: String(ws.accessStatus),
    tone: "neutral" as ChipTone,
    icon: "help",
    meaning: "",
  };
  const problem = ws.accessStatus !== null && ws.accessStatus !== "ok";
  const hasList = ws.users.length > 0 || ws.workspaceDomains.length > 0;
  const note = newClientNote(ws, pool);
  // Every user row saved by one audit carries that audit's time.
  const savedAt = ws.users.reduce<string | null>(
    (latest, x) => (!latest || x.auditedAt > latest ? x.auditedAt : latest),
    null,
  );
  const listedOthers = ws.users.filter((x) => !x.isOperator).length;
  const domains = [...ws.workspaceDomains].sort(
    (a, b) => Number(b.isPrimary) - Number(a.isPrimary) || a.domain.localeCompare(b.domain),
  );
  const q = filter.trim().toLowerCase();
  const users = q
    ? ws.users.filter(
        (x) => x.email.toLowerCase().includes(q) || (x.fullName ?? "").toLowerCase().includes(q),
      )
    : ws.users;

  return (
    <>
      <div className="p-md flex flex-col gap-xs">
        <div className="flex flex-wrap items-center gap-x-sm gap-y-1">
          <Chip tone={meta.tone} icon={meta.icon}>
            {meta.label}
          </Chip>
          <span className="text-body text-text-secondary">{meta.meaning}</span>
        </div>
        <div className="text-caption text-text-muted">
          {ws.accessCheckedAt ? (
            <>
              Last checked{" "}
              <span
                className="text-text-secondary"
                title={new Date(ws.accessCheckedAt).toLocaleString()}
              >
                {relativeTime(ws.accessCheckedAt)}
              </span>{" "}
              as{" "}
            </>
          ) : (
            "Stored admin: "
          )}
          <span className="font-mono text-text-secondary">{ws.impersonationEmail}</span>
        </div>
        {ws.accessError && (
          <div
            className={`text-caption break-words rounded-lg border px-sm py-1.5 ${
              ws.accessStatus === "error"
                ? "bg-warning-bg border-warning/20 text-status-warning-text"
                : "bg-danger-bg border-danger/20 text-status-failed-text"
            }`}
          >
            <span className="font-medium">Last error:</span> {ws.accessError}
          </div>
        )}
        <div
          className={`text-caption flex items-start gap-1 ${
            note.ok ? "text-status-active-text" : "text-text-secondary"
          }`}
        >
          <span className="material-symbols-outlined text-[16px]">
            {note.ok ? "person_add" : "person_add_disabled"}
          </span>
          <span>{note.text}</span>
        </div>
        {problem && hasList && (
          <div className="mt-1 bg-warning-bg border border-warning/20 text-status-warning-text text-caption rounded-lg px-sm py-1.5 flex items-start gap-1">
            <span className="material-symbols-outlined text-[16px]">history</span>
            <span>
              The last check did not work, so the domains and users below may be out of date.{" "}
              {savedAt
                ? `They were saved by the audit on ${new Date(savedAt).toLocaleString()}.`
                : "They were saved by an earlier audit."}
            </span>
          </div>
        )}
        {!hasList && (
          <div className="mt-1 bg-bg-muted border border-border-base text-text-secondary text-caption rounded-lg px-sm py-1.5">
            No domains or users saved yet. They are saved when an audit works.
            {ws.workspaceUserCount !== null &&
              ` A license sync counted ${plural(ws.workspaceUserCount, "user")} besides our admin.`}
          </div>
        )}
      </div>

      {hasList && (
        <>
          <div className="px-md py-sm border-t border-border-base">
            <div className="text-caption uppercase tracking-wider text-text-muted mb-xs">
              Domains ({domains.length})
            </div>
            {domains.length === 0 ? (
              <div className="text-caption text-text-muted">No domains saved.</div>
            ) : (
              <ul className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-xs max-h-64 overflow-y-auto">
                {domains.map((d) => (
                  <li
                    key={d.domain}
                    className="flex items-center justify-between gap-sm min-w-0 rounded-lg border border-border-base px-sm py-1.5"
                  >
                    <span className="font-mono text-[13px] text-text-primary truncate" title={d.domain}>
                      {d.domain}
                    </span>
                    <span className="flex items-center gap-1 shrink-0">
                      {d.isPrimary && <Chip tone="brand">Primary</Chip>}
                      <Chip tone={d.verified ? "success" : "warning"}>
                        {d.verified ? "Verified" : "Not verified"}
                      </Chip>
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </div>

          <div className="px-md py-sm border-t border-border-base flex flex-wrap items-center gap-x-md gap-y-xs">
            <span className="text-caption uppercase tracking-wider text-text-muted">
              Users ({ws.users.length})
            </span>
            {ws.workspaceUserCount !== null && (
              <span className="text-body text-text-secondary">
                <span className="font-semibold text-text-primary">{ws.workspaceUserCount}</span>{" "}
                {ws.workspaceUserCount === 1 ? "user" : "users"} besides our admin
                {ws.workspaceAdminCount !== null && (
                  <>
                    ,{" "}
                    <span className="font-semibold text-text-primary">{ws.workspaceAdminCount}</span>{" "}
                    {ws.workspaceAdminCount === 1 ? "super-admin" : "super-admins"}
                  </>
                )}
              </span>
            )}
            {savedAt && (
              <span className="text-caption text-text-muted" title={new Date(savedAt).toLocaleString()}>
                List saved {relativeTime(savedAt)}
              </span>
            )}
            {ws.users.length > 10 && (
              <div className="relative w-full sm:w-64 sm:ml-auto">
                <span className="material-symbols-outlined absolute left-2.5 top-1/2 -translate-y-1/2 text-text-muted text-[16px]">
                  search
                </span>
                <input
                  className="w-full pl-8 pr-3 py-1.5 bg-bg-surface border border-border-base rounded text-body focus:outline-none focus:ring-2 focus:ring-brand-primary/20 focus:border-brand-primary"
                  placeholder="Filter by email or name"
                  aria-label="Filter users by email or name"
                  value={filter}
                  onChange={(e) => setFilter(e.target.value)}
                />
              </div>
            )}
          </div>
          {ws.workspaceUserCount !== null && ws.workspaceUserCount !== listedOthers && (
            <div className="px-md pb-sm text-caption text-status-warning-text">
              A later check counted {plural(ws.workspaceUserCount, "user")} besides our admin, but
              this list has {listedOthers}. Run an audit to refresh the list.
            </div>
          )}

          <div className="overflow-auto max-h-[28rem] border-t border-border-base">
            <table className="w-full text-left border-collapse dense-table">
              <thead className="bg-bg-muted text-label text-text-secondary sticky top-0 z-[1]">
                <tr>
                  <th className="px-md py-sm font-medium">Email</th>
                  <th className="px-md py-sm font-medium">Name</th>
                  <th className="px-md py-sm font-medium">Role</th>
                  <th className="px-md py-sm font-medium">Status</th>
                  <th className="px-md py-sm font-medium">Last login</th>
                  <th className="px-md py-sm font-medium">Created</th>
                </tr>
              </thead>
              <tbody className="text-body text-text-primary divide-y divide-border-base">
                {users.map((x) => (
                  <tr
                    key={x.id}
                    className={`transition-colors ${
                      x.isOperator ? "bg-brand-primary/5" : "hover:bg-bg-app"
                    }`}
                  >
                    <td className="px-md py-sm font-mono text-[13px]">{x.email}</td>
                    <td className="px-md py-sm">
                      {x.fullName || <span className="text-text-muted">—</span>}
                    </td>
                    <td className="px-md py-sm">
                      <div className="flex flex-wrap gap-1">
                        {x.isOperator && <Chip tone="brand">Our admin</Chip>}
                        {x.isAdmin && <Chip tone="pending">Super admin</Chip>}
                        {x.isDelegatedAdmin && <Chip tone="neutral">Delegated admin</Chip>}
                        {!x.isOperator && !x.isAdmin && !x.isDelegatedAdmin && (
                          <span className="text-text-muted">—</span>
                        )}
                      </div>
                    </td>
                    <td className="px-md py-sm">
                      {x.suspended ? (
                        <Chip tone="danger">Suspended</Chip>
                      ) : (
                        <Chip tone="success">Active</Chip>
                      )}
                    </td>
                    <td className="px-md py-sm text-caption text-text-muted whitespace-nowrap">
                      {x.lastLoginAt ? new Date(x.lastLoginAt).toLocaleDateString() : "Never"}
                    </td>
                    <td className="px-md py-sm text-caption text-text-muted whitespace-nowrap">
                      {x.googleCreatedAt ? new Date(x.googleCreatedAt).toLocaleDateString() : "—"}
                    </td>
                  </tr>
                ))}
                {users.length === 0 && (
                  <tr>
                    <td colSpan={6} className="px-md py-lg text-center text-text-muted">
                      {q ? "No users match this filter." : "No users saved."}
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </>
      )}
    </>
  );
}
