import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useParams } from "react-router-dom";
import { admins } from "../api/endpoints";
import { usePermission } from "../hooks/usePermission";
import StatCard from "../components/StatCard";
import Chip from "../components/Chip";
import type {
  DomainVerifyStatus,
  OrderDomainStatus,
  OrderUserStatus,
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
  });

  // Password reveal — admin + super_admin only (backend also enforces this).
  const perm = usePermission();
  const [revealed, setRevealed] = useState<string | null>(null);
  const reveal = useMutation({
    mutationFn: () => admins.revealPassword(id!),
    onSuccess: (data) => setRevealed(data.password ?? "(no password saved)"),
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
