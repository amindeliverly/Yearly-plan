import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { adminMutations, admins } from "../api/endpoints";
import ConfirmModal from "../components/ConfirmModal";
import { usePermission } from "../hooks/usePermission";
import { providerColor } from "../lib/providerColor";

function statusBadge(status: string): string {
  if (status === "active") return "bg-success-bg text-status-active-text border-success/20";
  if (status === "suspended") return "bg-warning-bg text-status-warning-text border-warning/20";
  return "bg-bg-muted text-text-secondary border-border-base";
}

function freeBadge(free: number | null): string {
  if (free === null) return "bg-bg-muted text-text-muted";
  if (free <= 2) return "bg-danger-bg text-status-failed-text font-bold";
  if (free <= 5) return "bg-warning-bg text-status-warning-text font-bold";
  return "bg-success-bg text-status-active-text font-bold";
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

export default function AdminPools() {
  const [search, setSearch] = useState("");
  const [status, setStatus] = useState<string>("");
  const qc = useQueryClient();
  const perm = usePermission();

  const list = useQuery({
    queryKey: ["admin-pools", { search, status }],
    queryFn: () =>
      admins.list({ search, ...(status && { status }), orderBy: "name", limit: 1000 }),
  });

  const sync = useMutation({
    mutationFn: admins.verifyAndSync,
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["admin-pools"] });
    },
  });

  const suspend = useMutation({
    mutationFn: ({ id, status }: { id: string; status: string }) =>
      admins.update(id, { status }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["admin-pools"] }),
  });

  const [decommissionTarget, setDecommissionTarget] = useState<{
    id: string;
    name: string;
    forceMode?: boolean;
    activeDomains?: number;
  } | null>(null);
  const [decomError, setDecomError] = useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<{ id: string; name: string } | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  const hardDelete = useMutation({
    mutationFn: (id: string) => adminMutations.hardDelete(id),
    onSuccess: () => {
      setDeleteTarget(null);
      qc.invalidateQueries({ queryKey: ["admin-pools"] });
    },
    onError: (err: { response?: { data?: { reason?: string } }; message: string }) => {
      setDeleteError(err.response?.data?.reason ?? err.message);
    },
  });

  const decommission = useMutation({
    mutationFn: ({ id, force }: { id: string; force: boolean }) =>
      adminMutations.decommission(id, force),
    onSuccess: (data) => {
      if (!data.ok && data.activeOrderDomains > 0) {
        setDecommissionTarget((t) =>
          t ? { ...t, forceMode: true, activeDomains: data.activeOrderDomains } : t,
        );
        setDecomError(data.message);
        return;
      }
      setDecommissionTarget(null);
      qc.invalidateQueries({ queryKey: ["admin-pools"] });
    },
    onError: (err: { response?: { data?: { message?: string; activeOrderDomains?: number } }; message: string }) => {
      const data = err.response?.data;
      if (data?.activeOrderDomains && data.activeOrderDomains > 0) {
        setDecommissionTarget((t) =>
          t ? { ...t, forceMode: true, activeDomains: data.activeOrderDomains } : t,
        );
      }
      setDecomError(data?.message ?? err.message);
    },
  });

  return (
    <div className="flex flex-col gap-lg">
      <div className="flex justify-between items-end">
        <div>
          <h1 className="text-display font-display text-text-primary tracking-tight">Admin Pools</h1>
          <p className="text-body text-text-secondary mt-1">
            All Google Workspace admin accounts and their license capacity.
          </p>
        </div>
        {perm.isSuperAdmin && (
          <div className="flex gap-sm">
            <Link to="/admin-pools/bulk-import" className="btn-secondary">
              <span className="material-symbols-outlined text-[18px]">upload</span>
              Bulk Import (CSV)
            </Link>
            <Link to="/admin-pools/new" className="btn-primary">
              <span className="material-symbols-outlined text-[18px]">add</span>
              Add Admin Pool
            </Link>
          </div>
        )}
      </div>

      <div className="bg-bg-surface border border-border-base rounded-xl shadow-sm overflow-hidden flex flex-col">
        <div className="p-md border-b border-border-base flex justify-between items-center gap-md">
          <div className="relative flex-1 max-w-md">
            <span className="material-symbols-outlined absolute left-3 top-1/2 -translate-y-1/2 text-text-muted text-[18px]">
              search
            </span>
            <input
              className="w-full pl-10 pr-4 py-2 bg-bg-surface border border-border-base rounded text-body focus:outline-none focus:ring-2 focus:ring-brand-primary/20 focus:border-brand-primary"
              placeholder="Search by name, domain, or email..."
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
          </div>
          <select
            className="bg-bg-surface border border-border-base rounded py-1.5 pl-3 pr-8 text-body focus:outline-none focus:ring-2 focus:ring-brand-primary/20 focus:border-brand-primary cursor-pointer"
            value={status}
            onChange={(e) => setStatus(e.target.value)}
          >
            <option value="">All statuses</option>
            <option value="active">Active</option>
            <option value="suspended">Suspended</option>
            <option value="decommissioned">Decommissioned</option>
          </select>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse">
            <thead className="bg-bg-muted text-label text-text-secondary">
              <tr>
                <th className="px-md py-sm font-medium">Name</th>
                <th className="px-md py-sm font-medium">Domain</th>
                <th className="px-md py-sm font-medium">Project</th>
                <th className="px-md py-sm font-medium">Provider</th>
                <th className="px-md py-sm font-medium">Impersonation</th>
                <th className="px-md py-sm font-medium text-right">Total</th>
                <th className="px-md py-sm font-medium text-right">Used</th>
                <th className="px-md py-sm font-medium text-right">Free</th>
                <th className="px-md py-sm font-medium">Status</th>
                <th className="px-md py-sm font-medium">Last Sync</th>
                <th className="px-md py-sm font-medium text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="text-body text-text-primary divide-y divide-border-base">
              {list.data?.items.map((a) => (
                <tr key={a.id} className="hover:bg-bg-app transition-colors">
                  <td className="px-md py-sm whitespace-nowrap">
                    <Link
                      to={`/admin-pools/${a.id}`}
                      className="font-medium text-brand-primary hover:text-brand-primary-hover hover:underline"
                    >
                      {a.display_name}
                    </Link>
                  </td>
                  <td className="px-md py-sm whitespace-nowrap font-mono text-text-secondary text-[13px]">
                    {a.domain}
                  </td>
                  <td className="px-md py-sm whitespace-nowrap text-caption">
                    {a.project_sheet ? (
                      <a
                        href={a.project_sheet}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="text-brand-primary hover:underline inline-flex items-center gap-1"
                      >
                        {a.project_name || "Sheet"}
                        <span className="material-symbols-outlined text-[14px]">open_in_new</span>
                      </a>
                    ) : (
                      a.project_name || <span className="text-text-muted">—</span>
                    )}
                  </td>
                  <td className="px-md py-sm whitespace-nowrap">
                    {a.provider ? (
                      <span
                        className={`inline-flex items-center px-2 py-0.5 rounded-full text-caption border ${providerColor(a.provider)}`}
                      >
                        {a.provider}
                      </span>
                    ) : (
                      <span className="text-text-muted text-caption">—</span>
                    )}
                  </td>
                  <td className="px-md py-sm whitespace-nowrap text-text-muted text-caption">
                    {a.impersonation_email}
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
                  <td className="px-md py-sm whitespace-nowrap">
                    <span className={`inline-flex items-center px-2 py-0.5 rounded text-caption border ${statusBadge(a.status)}`}>
                      {a.status}
                    </span>
                  </td>
                  <td className="px-md py-sm whitespace-nowrap text-text-muted text-caption">
                    {relativeTime(a.license_synced_at)}
                  </td>
                  <td className="px-md py-sm whitespace-nowrap text-right">
                    <div className="inline-flex items-center gap-1">
                      {perm.isSupport && (
                        <button
                          onClick={() => sync.mutate(a.id)}
                          disabled={sync.isPending}
                          title="Sync"
                          className="text-text-muted hover:text-brand-primary p-1 rounded hover:bg-brand-primary/10 disabled:opacity-50"
                        >
                          <span className={`material-symbols-outlined text-[18px] ${sync.isPending ? "spinner" : ""}`}>
                            sync
                          </span>
                        </button>
                      )}
                      {perm.isAdmin && (
                        <Link
                          to={`/admin-pools/${a.id}/edit`}
                          title="Edit"
                          className="text-text-muted hover:text-brand-primary p-1 rounded hover:bg-brand-primary/10"
                        >
                          <span className="material-symbols-outlined text-[18px]">edit</span>
                        </Link>
                      )}
                      {perm.isAdmin && a.status === "active" && (
                        <button
                          onClick={() => suspend.mutate({ id: a.id, status: "suspended" })}
                          title="Suspend"
                          className="text-text-muted hover:text-status-warning-text p-1 rounded hover:bg-warning-bg"
                        >
                          <span className="material-symbols-outlined text-[18px]">pause_circle</span>
                        </button>
                      )}
                      {perm.isAdmin && a.status === "suspended" && (
                        <button
                          onClick={() => suspend.mutate({ id: a.id, status: "active" })}
                          title="Activate"
                          className="text-text-muted hover:text-status-active-text p-1 rounded hover:bg-success-bg"
                        >
                          <span className="material-symbols-outlined text-[18px]">play_circle</span>
                        </button>
                      )}
                      {perm.isSuperAdmin && a.status !== "decommissioned" && (
                        <button
                          onClick={() => {
                            setDecomError(null);
                            setDecommissionTarget({ id: a.id, name: a.display_name });
                          }}
                          title="Decommission"
                          className="text-text-muted hover:text-danger p-1 rounded hover:bg-danger-bg"
                        >
                          <span className="material-symbols-outlined text-[18px]">power_settings_new</span>
                        </button>
                      )}
                      {perm.isSuperAdmin && (
                        <button
                          onClick={() => {
                            setDeleteError(null);
                            setDeleteTarget({ id: a.id, name: a.display_name });
                          }}
                          title="Hard delete"
                          className="text-text-muted hover:text-danger p-1 rounded hover:bg-danger-bg"
                        >
                          <span className="material-symbols-outlined text-[18px]">delete</span>
                        </button>
                      )}
                    </div>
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
          <div className="py-xl text-center text-text-muted">
            No admin pools yet. Add your first one to get started.
          </div>
        )}
      </div>

      <ConfirmModal
        open={deleteTarget !== null}
        title={`Hard-delete "${deleteTarget?.name}"?`}
        message={
          <>
            <p>
              This <strong>permanently removes</strong> the admin pool from our system.
              The pool will be refused if any historical orders, domains, or users reference it.
            </p>
            <p className="mt-2 text-caption text-text-muted">
              Note: this does NOT touch Google. The Workspace admin account itself stays untouched.
              For pools with history, use Decommission instead.
            </p>
          </>
        }
        confirmLabel="Hard Delete"
        requireText={deleteTarget?.name}
        busy={hardDelete.isPending}
        errorMessage={deleteError}
        onConfirm={() => {
          if (deleteTarget) hardDelete.mutate(deleteTarget.id);
        }}
        onClose={() => setDeleteTarget(null)}
      />

      <ConfirmModal
        open={decommissionTarget !== null}
        title={`Decommission "${decommissionTarget?.name}"?`}
        message={
          <>
            <p>
              The pool will be marked <strong>decommissioned</strong>. New orders won't be routed
              here, but existing users and domains stay intact in Google.
            </p>
            {decommissionTarget?.forceMode && (
              <p className="mt-2 text-status-warning-text bg-warning-bg p-2 rounded text-caption">
                This pool still has <strong>{decommissionTarget.activeDomains}</strong> active order domain(s).
                Confirming again will force-decommission and proceed.
              </p>
            )}
          </>
        }
        confirmLabel={decommissionTarget?.forceMode ? "Force Decommission" : "Decommission"}
        busy={decommission.isPending}
        errorMessage={decomError}
        onConfirm={() => {
          if (!decommissionTarget) return;
          decommission.mutate({
            id: decommissionTarget.id,
            force: decommissionTarget.forceMode ?? false,
          });
        }}
        onClose={() => setDecommissionTarget(null)}
      />
    </div>
  );
}
