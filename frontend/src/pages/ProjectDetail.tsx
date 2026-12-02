import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useParams } from "react-router-dom";
import { projects } from "../api/endpoints";
import { providerColor } from "../lib/providerColor";
import { usePermission } from "../hooks/usePermission";
import StatCard from "../components/StatCard";
import ConfirmModal from "../components/ConfirmModal";
import type { OrderDomainStatus } from "../api/types";

const DOMAIN_BADGE: Record<OrderDomainStatus, string> = {
  pending_provision: "bg-bg-muted text-text-secondary border-border-base",
  provisioning: "bg-info-bg text-status-pending-text border-info/20",
  active: "bg-success-bg text-status-active-text border-success/20",
  failed: "bg-danger-bg text-status-failed-text border-danger/20",
  cancelled: "bg-bg-muted text-text-muted border-border-base",
};

export default function ProjectDetail() {
  const { name: raw } = useParams<{ name: string }>();
  const name = decodeURIComponent(raw ?? "");

  const project = useQuery({
    queryKey: ["project", name],
    queryFn: () => projects.get(name),
  });

  const qc = useQueryClient();
  const perm = usePermission();
  const [confirmCancel, setConfirmCancel] = useState(false);
  const [cancelError, setCancelError] = useState<string | null>(null);
  const cancelMut = useMutation({
    mutationFn: () => projects.cancel(name),
    onSuccess: () => {
      setConfirmCancel(false);
      qc.invalidateQueries({ queryKey: ["project", name] });
    },
    onError: (err: { response?: { data?: { message?: string } }; message: string }) =>
      setCancelError(err.response?.data?.message ?? err.message),
  });

  if (project.isLoading) return <div className="text-text-muted">Loading...</div>;
  if (!project.data) return <div className="text-text-muted">Not found</div>;
  const p = project.data;

  // Flatten every domain across the project's pools, tagging which pool it sits in.
  const allDomains = p.pools.flatMap((u) =>
    u.domains.map((d) => ({ ...d, poolDomain: u.admin.domain })),
  );

  return (
    <div className="flex flex-col gap-lg">
      <Link
        to="/projects"
        className="text-caption text-text-secondary hover:text-brand-primary inline-flex items-center gap-1 w-fit"
      >
        <span className="material-symbols-outlined text-[16px]">arrow_back</span>
        Back to projects
      </Link>

      <div className="flex items-start justify-between gap-md">
        <div>
          <div className="flex items-center gap-2 flex-wrap">
            <h1 className="text-display font-display text-text-primary tracking-tight flex items-center gap-2">
              <span className="material-symbols-outlined">folder_open</span>
              {p.projectName}
            </h1>
            {p.code && (
              <span
                title="Project order ID"
                className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-label font-mono font-semibold bg-brand-primary/10 text-brand-primary border border-brand-primary/20"
              >
                <span className="material-symbols-outlined text-[14px]">tag</span>
                {p.code}
              </span>
            )}
          </div>
          <p className="text-body text-text-secondary mt-1">
            {p.adminCount} admin pool{p.adminCount === 1 ? "" : "s"} in this project.
            {p.notes ? ` ${p.notes}` : ""}
          </p>
        </div>
        {perm.isAdmin && p.totals.activeDomains > 0 && (
          <button
            className="btn-danger shrink-0"
            onClick={() => {
              setCancelError(null);
              setConfirmCancel(true);
            }}
          >
            <span className="material-symbols-outlined text-[18px]">cancel</span>
            Cancel project
          </button>
        )}
      </div>

      <ConfirmModal
        open={confirmCancel}
        title={`Cancel project ${p.code ?? p.projectName}?`}
        message={
          <>
            <p>
              This will <strong>delete every active client user and domain</strong> across all{" "}
              {p.adminCount} pool{p.adminCount === 1 ? "" : "s"} in this project (super-admins are
              demoted first), free their licenses, and return the pools to the available pool. This
              cannot be undone.
            </p>
            <p className="mt-2">
              {p.totals.activeDomains} active domain{p.totals.activeDomains === 1 ? "" : "s"} ·{" "}
              {p.totals.activeUsers} active user{p.totals.activeUsers === 1 ? "" : "s"}
            </p>
          </>
        }
        confirmLabel="Cancel entire project"
        requireText={p.projectName}
        busy={cancelMut.isPending}
        errorMessage={cancelError}
        onConfirm={() => cancelMut.mutate()}
        onClose={() => setConfirmCancel(false)}
      />

      <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-sm">
        <StatCard label="Admin Pools" value={p.adminCount} tone="brand" icon="dns" />
        <StatCard label="Total Seats" value={p.totals.totalLicenses} tone="brand" icon="confirmation_number" />
        <StatCard label="Active Domains" value={p.totals.activeDomains} tone="success" icon="language" />
        <StatCard label="Active Users" value={p.totals.activeUsers} tone="success" icon="group" />
        <StatCard label="Clients" value={p.totals.uniqueClients} tone="info" icon="badge" />
        <StatCard label="Orders" value={p.totals.uniqueOrders} tone="info" icon="receipt_long" />
      </div>

      {/* Admin pools in this project */}
      <div className="bg-bg-surface border border-border-base rounded-xl shadow-sm overflow-hidden">
        <div className="px-md py-sm border-b border-border-base text-label text-text-secondary font-medium">
          Admin pools
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse dense-table">
            <thead className="bg-bg-muted text-label text-text-secondary">
              <tr>
                <th className="px-md py-sm font-medium">Name</th>
                <th className="px-md py-sm font-medium">Domain</th>
                <th className="px-md py-sm font-medium">Provider</th>
                <th className="px-md py-sm font-medium text-right">Seats</th>
                <th className="px-md py-sm font-medium text-right">Active Domains</th>
                <th className="px-md py-sm font-medium text-right">Active Users</th>
                <th className="px-md py-sm font-medium">Status</th>
              </tr>
            </thead>
            <tbody className="text-body text-text-primary divide-y divide-border-base">
              {p.pools.map((u) => (
                <tr key={u.admin.id} className="hover:bg-bg-app transition-colors">
                  <td className="px-md py-sm whitespace-nowrap">
                    <Link
                      to={`/admin-pools/${u.admin.id}`}
                      className="font-medium text-brand-primary hover:text-brand-primary-hover hover:underline"
                    >
                      {u.admin.displayName}
                    </Link>
                  </td>
                  <td className="px-md py-sm whitespace-nowrap font-mono text-text-secondary text-[13px]">
                    {u.admin.domain}
                  </td>
                  <td className="px-md py-sm whitespace-nowrap">
                    {u.admin.provider ? (
                      <span
                        className={`inline-flex items-center px-2 py-0.5 rounded-full text-caption border ${providerColor(u.admin.provider)}`}
                      >
                        {u.admin.provider}
                      </span>
                    ) : (
                      <span className="text-text-muted">—</span>
                    )}
                  </td>
                  <td className="px-md py-sm whitespace-nowrap text-right">{u.admin.totalLicenses}</td>
                  <td className="px-md py-sm whitespace-nowrap text-right">{u.stats.activeDomains}</td>
                  <td className="px-md py-sm whitespace-nowrap text-right">{u.stats.activeUsers}</td>
                  <td className="px-md py-sm whitespace-nowrap">
                    <span className="inline-flex items-center px-2 py-0.5 rounded text-caption border bg-bg-muted text-text-secondary border-border-base">
                      {u.admin.status}
                    </span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      {/* Domains / clients / orders across the project */}
      <div className="bg-bg-surface border border-border-base rounded-xl shadow-sm overflow-hidden">
        <div className="px-md py-sm border-b border-border-base text-label text-text-secondary font-medium">
          Domains, clients &amp; orders
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse dense-table">
            <thead className="bg-bg-muted text-label text-text-secondary">
              <tr>
                <th className="px-md py-sm font-medium">Domain</th>
                <th className="px-md py-sm font-medium">Client</th>
                <th className="px-md py-sm font-medium">Order</th>
                <th className="px-md py-sm font-medium text-right">Seats</th>
                <th className="px-md py-sm font-medium">Status</th>
                <th className="px-md py-sm font-medium">Pool</th>
              </tr>
            </thead>
            <tbody className="text-body text-text-primary divide-y divide-border-base">
              {allDomains.map((d) => (
                <tr key={d.id} className="hover:bg-bg-app transition-colors">
                  <td className="px-md py-sm whitespace-nowrap font-mono text-[13px]">{d.domain}</td>
                  <td className="px-md py-sm whitespace-nowrap">
                    <Link
                      to={`/clients/${d.order.client.id}`}
                      className="text-brand-primary hover:underline"
                    >
                      {d.order.client.fullName}
                    </Link>
                  </td>
                  <td className="px-md py-sm whitespace-nowrap">
                    <Link
                      to={`/orders/${d.order.id}`}
                      className="text-brand-primary hover:underline font-mono text-[13px]"
                    >
                      {d.order.orderNumber}
                    </Link>
                  </td>
                  <td className="px-md py-sm whitespace-nowrap text-right">{d.seatsRequested}</td>
                  <td className="px-md py-sm whitespace-nowrap">
                    <span
                      className={`inline-flex items-center px-2 py-0.5 rounded text-caption border ${DOMAIN_BADGE[d.status]}`}
                    >
                      {d.status}
                    </span>
                  </td>
                  <td className="px-md py-sm whitespace-nowrap font-mono text-text-muted text-[13px]">
                    {d.poolDomain}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {allDomains.length === 0 && (
          <div className="py-xl text-center text-text-muted">No domains provisioned in this project yet.</div>
        )}
      </div>
    </div>
  );
}
