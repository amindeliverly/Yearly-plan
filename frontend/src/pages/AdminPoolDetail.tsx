import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useParams } from "react-router-dom";
import { admins } from "../api/endpoints";
import type {
  DomainVerifyStatus,
  OrderDomainStatus,
  OrderUserStatus,
} from "../api/types";

const DOMAIN_BADGE: Record<OrderDomainStatus, string> = {
  pending_provision: "bg-slate-100 text-slate-700",
  provisioning: "bg-blue-100 text-blue-700",
  active: "bg-emerald-100 text-emerald-700",
  failed: "bg-red-100 text-red-700",
  cancelled: "bg-slate-100 text-slate-500",
};
const USER_BADGE: Record<OrderUserStatus, string> = {
  pending: "bg-slate-100 text-slate-700",
  active: "bg-emerald-100 text-emerald-700",
  failed: "bg-red-100 text-red-700",
  deleted: "bg-slate-100 text-slate-500",
};
const VERIFY_BADGE: Record<DomainVerifyStatus, string> = {
  unverified: "bg-slate-100 text-slate-700",
  pending_dns: "bg-amber-100 text-amber-800",
  verifying: "bg-blue-100 text-blue-700",
  verified: "bg-emerald-100 text-emerald-700",
  failed: "bg-red-100 text-red-700",
};

type Tab = "active" | "cancelled" | "all";
type View = "domains" | "users";

export default function AdminPoolDetail() {
  const { id } = useParams<{ id: string }>();
  const qc = useQueryClient();
  const [tab, setTab] = useState<Tab>("active");
  const [view, setView] = useState<View>("domains");

  const usage = useQuery({
    queryKey: ["admin-usage", id],
    queryFn: () => admins.usage(id!),
  });
  const sync = useMutation({
    mutationFn: () => admins.verifyAndSync(id!),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["admin-usage", id] }),
  });

  if (usage.isLoading) return <div>Loading...</div>;
  if (!usage.data) return <div>Not found</div>;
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
    <div className="max-w-6xl">
      <Link to="/admin-pools" className="text-blue-600 text-sm hover:underline">
        ← Back to admin pools
      </Link>
      <div className="flex items-baseline justify-between mt-2 mb-6">
        <div>
          <h1 className="text-2xl font-semibold">{u.admin.displayName}</h1>
          <p className="text-sm text-slate-500 mt-1">
            {u.admin.domain} · {u.admin.primaryEmail}
            {u.admin.skuId && ` · SKU ${u.admin.skuId}`}
          </p>
        </div>
        <div className="flex gap-2">
          <button
            className="btn-secondary"
            onClick={() => sync.mutate()}
            disabled={sync.isPending}
          >
            {sync.isPending ? "Syncing..." : "Sync now"}
          </button>
          <Link to={`/admin-pools/${u.admin.id}/edit`} className="btn-secondary">
            Edit
          </Link>
        </div>
      </div>

      <div className="grid grid-cols-4 gap-3 mb-6">
        <Stat
          label="Active Domains"
          value={u.stats.activeDomains}
          tone="text-emerald-700"
        />
        <Stat
          label="Active Users"
          value={u.stats.activeUsers}
          tone="text-emerald-700"
        />
        <Stat
          label="Cancelled Domains"
          value={u.stats.cancelledDomains}
          tone="text-slate-500"
        />
        <Stat
          label="Cancelled Users"
          value={u.stats.cancelledUsers}
          tone="text-slate-500"
        />
        <Stat label="Total Licenses" value={u.admin.totalLicenses} />
        <Stat label="Used Right Now" value={u.stats.activeUsers} />
        <Stat
          label="Free"
          value={u.admin.totalLicenses - u.stats.activeUsers}
          tone={
            u.admin.totalLicenses - u.stats.activeUsers <= 2
              ? "text-red-700"
              : "text-emerald-700"
          }
        />
        <Stat label="Unique Clients" value={u.stats.uniqueClientsActive} />
      </div>

      <div className="card">
        <div className="flex gap-2 mb-4 border-b border-slate-200">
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
          <div className="ml-auto flex gap-2">
            <TabBtn
              label="Domains view"
              active={view === "domains"}
              onClick={() => setView("domains")}
            />
            <TabBtn
              label="Users view"
              active={view === "users"}
              onClick={() => setView("users")}
            />
          </div>
        </div>

        {view === "domains" ? (
          <DomainsTable rows={filteredDomains} />
        ) : (
          <UsersTable rows={filteredUsers} />
        )}
      </div>
    </div>
  );

  function DomainsTable({
    rows,
  }: {
    rows: typeof u.domains;
  }) {
    if (rows.length === 0) {
      return <div className="py-8 text-center text-slate-500">No domains.</div>;
    }
    return (
      <div className="overflow-x-auto">
        <table className="w-full text-sm">
          <thead className="text-left text-slate-500 border-b border-slate-200">
            <tr>
              <th className="py-2">Domain</th>
              <th>Client</th>
              <th>Order</th>
              <th>Users</th>
              <th>Status</th>
              <th>Verify</th>
              <th>Added</th>
              <th>Removed</th>
              <th>Duration</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((d) => (
              <tr key={d.id} className="border-b border-slate-100 hover:bg-slate-50">
                <td className="py-2 font-mono text-xs">{d.domain}</td>
                <td>
                  <Link
                    to={`/clients/${d.order.client.id}`}
                    className="text-blue-600 hover:underline"
                  >
                    {d.order.client.fullName}
                  </Link>
                  <div className="text-xs text-slate-500">{d.order.client.email}</div>
                </td>
                <td>
                  <Link
                    to={`/orders/${d.order.id}`}
                    className="text-blue-600 hover:underline font-mono text-xs"
                  >
                    {d.order.orderNumber}
                  </Link>
                </td>
                <td className="text-xs">
                  {d.activeUserCount}/{d.userCount}
                </td>
                <td>
                  <span className={`badge ${DOMAIN_BADGE[d.status]}`}>{d.status}</span>
                </td>
                <td>
                  <span className={`badge ${VERIFY_BADGE[d.verificationStatus]}`}>
                    {d.verificationStatus}
                  </span>
                </td>
                <td className="text-xs text-slate-500">
                  {d.addedAt && new Date(d.addedAt).toLocaleDateString()}
                </td>
                <td className="text-xs text-slate-500">
                  {d.removedAt && new Date(d.removedAt).toLocaleDateString()}
                </td>
                <td className="text-xs">{d.durationDays !== null ? `${d.durationDays}d` : "—"}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    );
  }

  function UsersTable({
    rows,
  }: {
    rows: typeof u.users;
  }) {
    if (rows.length === 0) {
      return <div className="py-8 text-center text-slate-500">No users.</div>;
    }
    return (
      <div className="overflow-x-auto">
        <table className="w-full text-sm">
          <thead className="text-left text-slate-500 border-b border-slate-200">
            <tr>
              <th className="py-2">Email</th>
              <th>Name</th>
              <th>Domain</th>
              <th>Client</th>
              <th>Order</th>
              <th>Status</th>
              <th>Provisioned</th>
              <th>Deleted</th>
              <th>Duration</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((x) => (
              <tr key={x.id} className="border-b border-slate-100 hover:bg-slate-50">
                <td className="py-2 font-mono text-xs">{x.email}</td>
                <td className="text-xs">{x.fullName}</td>
                <td className="text-xs">{x.domain}</td>
                <td>
                  <Link
                    to={`/clients/${x.order.client.id}`}
                    className="text-blue-600 hover:underline"
                  >
                    {x.order.client.fullName}
                  </Link>
                </td>
                <td>
                  <Link
                    to={`/orders/${x.order.id}`}
                    className="text-blue-600 hover:underline font-mono text-xs"
                  >
                    {x.order.orderNumber}
                  </Link>
                </td>
                <td>
                  <span className={`badge ${USER_BADGE[x.status]}`}>{x.status}</span>
                </td>
                <td className="text-xs text-slate-500">
                  {x.provisionedAt && new Date(x.provisionedAt).toLocaleDateString()}
                </td>
                <td className="text-xs text-slate-500">
                  {x.deletedAt && new Date(x.deletedAt).toLocaleDateString()}
                </td>
                <td className="text-xs">{x.durationDays !== null ? `${x.durationDays}d` : "—"}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    );
  }
}

function Stat({ label, value, tone }: { label: string; value: number; tone?: string }) {
  return (
    <div className="card !p-4">
      <div className="text-xs uppercase text-slate-500">{label}</div>
      <div className={`text-2xl font-semibold mt-1 ${tone ?? ""}`}>{value}</div>
    </div>
  );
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
      className={`px-3 py-2 text-sm font-medium border-b-2 transition ${
        active
          ? "border-blue-600 text-blue-600"
          : "border-transparent text-slate-500 hover:text-slate-900"
      }`}
    >
      {label}
    </button>
  );
}
