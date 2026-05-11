import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { admins, licenses } from "../api/endpoints";
import { usePermission } from "../hooks/usePermission";

function StatTile({
  label,
  value,
  icon,
  tone,
}: {
  label: string;
  value: number | string;
  icon?: string;
  tone?: "neutral" | "success" | "warning" | "danger";
}) {
  const styles = {
    neutral: {
      wrap: "bg-bg-surface border-border-base",
      label: "text-text-muted",
      value: "text-text-primary",
    },
    success: {
      wrap: "bg-success-bg border-success/20",
      label: "text-status-active-text",
      value: "text-status-active-text",
    },
    warning: {
      wrap: "bg-warning-bg border-warning/20",
      label: "text-status-warning-text",
      value: "text-status-warning-text",
    },
    danger: {
      wrap: "bg-danger-bg border-danger/20",
      label: "text-status-failed-text",
      value: "text-status-failed-text",
    },
  }[tone ?? "neutral"];

  return (
    <div className={`border ${styles.wrap} rounded-lg p-sm shadow-sm flex flex-col justify-between`}>
      <div className={`text-caption uppercase tracking-wider flex items-center gap-1 ${styles.label}`}>
        {icon && <span className="material-symbols-outlined text-[14px]">{icon}</span>}
        {label}
      </div>
      <div className={`text-h2 font-display mt-2 ${styles.value}`}>{value}</div>
    </div>
  );
}

function freeBadge(free: number | null): string {
  if (free === null) return "bg-bg-muted text-text-muted";
  if (free <= 2) return "bg-danger-bg text-status-failed-text font-bold";
  if (free <= 5) return "bg-warning-bg text-status-warning-text font-bold";
  return "bg-success-bg text-status-active-text font-bold";
}

function statusBadge(status: string): string {
  if (status === "active") return "bg-success-bg text-status-active-text border-success/20";
  if (status === "suspended") return "bg-warning-bg text-status-warning-text border-warning/20";
  return "bg-bg-muted text-text-secondary border-border-base";
}

function relativeTime(iso: string | null | undefined): string {
  if (!iso) return "never";
  const diff = Date.now() - new Date(iso).getTime();
  const minutes = Math.floor(diff / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} hr ago`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days} day${days > 1 ? "s" : ""} ago`;
  return new Date(iso).toLocaleDateString();
}

export default function LicenseInventory() {
  const [search, setSearch] = useState("");
  const [order, setOrder] = useState<"free_licenses_asc" | "free_licenses_desc" | "name">(
    "free_licenses_asc",
  );
  const qc = useQueryClient();
  const perm = usePermission();

  const summary = useQuery({ queryKey: ["license-summary"], queryFn: licenses.summary });
  const list = useQuery({
    queryKey: ["admins", { search, order }],
    queryFn: () => admins.list({ search, orderBy: order, limit: 200 }),
  });

  const syncAll = useMutation({
    mutationFn: licenses.syncAll,
    onSuccess: () => {
      setTimeout(() => {
        qc.invalidateQueries({ queryKey: ["admins"] });
        qc.invalidateQueries({ queryKey: ["license-summary"] });
      }, 5_000);
    },
  });

  const syncOne = useMutation({
    mutationFn: licenses.syncOne,
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["admins"] });
      qc.invalidateQueries({ queryKey: ["license-summary"] });
    },
  });

  return (
    <div className="flex flex-col gap-lg">
      <div className="flex justify-between items-end">
        <div>
          <h1 className="text-display font-display text-text-primary tracking-tight">
            License Inventory
          </h1>
          <p className="text-body text-text-secondary mt-1">
            Overview of your Google Workspace admin pools and license allocations.
          </p>
        </div>
        {perm.isAdmin && (
          <button
            className="btn-primary"
            onClick={() => syncAll.mutate()}
            disabled={syncAll.isPending}
          >
            <span className={`material-symbols-outlined text-[18px] ${syncAll.isPending ? "spinner" : ""}`}>
              sync
            </span>
            {syncAll.isPending ? "Triggering..." : "Sync All Now"}
          </button>
        )}
      </div>

      {summary.data && (
        <div className="grid grid-cols-2 md:grid-cols-4 lg:grid-cols-7 gap-md">
          <StatTile label="Active Admins" value={summary.data.totalAdmins} />
          <StatTile label="Total Capacity" value={summary.data.totalCapacity} />
          <StatTile label="In Use" value={summary.data.totalUsed} />
          <StatTile label="Free Licenses" value={summary.data.totalFree} tone="success" />
          <StatTile label="Critical (≤2)" value={summary.data.critical} icon="error" tone="danger" />
          <StatTile label="Low (3-5)" value={summary.data.low} icon="warning" tone="warning" />
          <StatTile label="Healthy (≥6)" value={summary.data.healthy} icon="check_circle" tone="success" />
        </div>
      )}

      <div className="bg-bg-surface border border-border-base rounded-xl shadow-sm overflow-hidden flex flex-col">
        <div className="p-md border-b border-border-base flex justify-between items-center gap-md">
          <div className="relative flex-1 max-w-md">
            <span className="material-symbols-outlined absolute left-3 top-1/2 -translate-y-1/2 text-text-muted text-[18px]">
              search
            </span>
            <input
              className="w-full pl-10 pr-4 py-2 bg-bg-surface border border-border-base rounded text-body focus:outline-none focus:ring-2 focus:ring-brand-primary/20 focus:border-brand-primary transition-all"
              placeholder="Search pools or domains..."
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
          </div>
          <label className="text-label text-text-secondary flex items-center gap-2">
            Sort by:
            <select
              className="bg-bg-surface border border-border-base rounded py-1.5 pl-3 pr-8 text-body focus:outline-none focus:ring-2 focus:ring-brand-primary/20 focus:border-brand-primary cursor-pointer"
              value={order}
              onChange={(e) => setOrder(e.target.value as never)}
            >
              <option value="free_licenses_asc">Lowest free first</option>
              <option value="free_licenses_desc">Highest free first</option>
              <option value="name">Name (A-Z)</option>
            </select>
          </label>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse">
            <thead className="bg-bg-muted text-label text-text-secondary">
              <tr>
                <th className="px-md py-sm font-medium">Name</th>
                <th className="px-md py-sm font-medium">Domain</th>
                <th className="px-md py-sm font-medium text-right">Total</th>
                <th className="px-md py-sm font-medium text-right">Used</th>
                <th className="px-md py-sm font-medium text-right">Free</th>
                <th className="px-md py-sm font-medium">Last Sync</th>
                <th className="px-md py-sm font-medium">Status</th>
                <th className="px-md py-sm font-medium text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="text-body text-text-primary divide-y divide-border-base">
              {list.data?.items.map((a) => (
                <tr key={a.id} className="hover:bg-bg-app transition-colors group">
                  <td className="px-md py-sm whitespace-nowrap font-medium text-text-primary">
                    {a.display_name}
                  </td>
                  <td className="px-md py-sm whitespace-nowrap font-mono text-text-secondary text-[13px]">
                    {a.domain}
                  </td>
                  <td className="px-md py-sm whitespace-nowrap text-right">{a.total_licenses}</td>
                  <td className="px-md py-sm whitespace-nowrap text-right">
                    {a.used_licenses ?? "—"}
                  </td>
                  <td className="px-md py-sm whitespace-nowrap text-right">
                    <span className={`inline-flex items-center px-2 py-0.5 rounded-full text-label ${freeBadge(a.free_licenses)}`}>
                      {a.free_licenses ?? "—"}
                    </span>
                  </td>
                  <td className="px-md py-sm whitespace-nowrap text-text-muted text-caption">
                    {relativeTime(a.license_synced_at)}
                  </td>
                  <td className="px-md py-sm whitespace-nowrap">
                    <span className={`inline-flex items-center px-2 py-0.5 rounded text-caption border ${statusBadge(a.status)}`}>
                      {a.status}
                    </span>
                  </td>
                  <td className="px-md py-sm whitespace-nowrap text-right">
                    {perm.isSupport && (
                      <button
                        onClick={() => syncOne.mutate(a.id)}
                        disabled={syncOne.isPending}
                        title="Sync pool"
                        className="text-text-muted hover:text-brand-primary transition-colors p-1 rounded hover:bg-brand-primary/10 disabled:opacity-50"
                      >
                        <span className={`material-symbols-outlined text-[18px] ${syncOne.isPending ? "spinner" : ""}`}>
                          sync
                        </span>
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {list.isLoading && (
          <div className="py-xl text-center text-text-muted">Loading...</div>
        )}
        {!list.isLoading && (list.data?.items.length ?? 0) === 0 && (
          <div className="py-xl text-center text-text-muted">No admin pools found.</div>
        )}
      </div>
    </div>
  );
}
