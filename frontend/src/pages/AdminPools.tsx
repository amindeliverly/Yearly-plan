import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { adminMutations, admins } from "../api/endpoints";
import ConfirmModal from "../components/ConfirmModal";

const STATUS_BADGE: Record<string, string> = {
  active: "bg-emerald-100 text-emerald-700",
  suspended: "bg-amber-100 text-amber-800",
  decommissioned: "bg-slate-100 text-slate-500",
};

function freeColor(free: number | null): string {
  if (free === null) return "bg-slate-100 text-slate-700";
  if (free <= 2) return "bg-red-100 text-red-700";
  if (free <= 5) return "bg-amber-100 text-amber-800";
  return "bg-emerald-100 text-emerald-700";
}

export default function AdminPools() {
  const [search, setSearch] = useState("");
  const [status, setStatus] = useState<string>("");
  const qc = useQueryClient();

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
    <div>
      <div className="flex items-baseline justify-between mb-6">
        <h1 className="text-2xl font-semibold">Admin Pools</h1>
        <div className="flex gap-2">
          <Link to="/admin-pools/bulk-import" className="btn-secondary">
            ⬆ Bulk Import (CSV)
          </Link>
          <Link to="/admin-pools/new" className="btn-primary">
            + Add Admin Pool
          </Link>
        </div>
      </div>

      <div className="card">
        <div className="flex gap-3 mb-4">
          <input
            className="input flex-1"
            placeholder="Search by name, domain, or email..."
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
          <select
            className="input w-48"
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
          <table className="w-full text-sm">
            <thead className="text-left text-slate-500 border-b border-slate-200">
              <tr>
                <th className="py-2">Name</th>
                <th>Domain</th>
                <th>Impersonation</th>
                <th>Total</th>
                <th>Used</th>
                <th>Free</th>
                <th>Status</th>
                <th>Last Sync</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              {list.data?.items.map((a) => (
                <tr key={a.id} className="border-b border-slate-100 hover:bg-slate-50">
                  <td className="py-2 font-medium">
                    <Link
                      to={`/admin-pools/${a.id}`}
                      className="text-blue-600 hover:underline"
                    >
                      {a.display_name}
                    </Link>
                  </td>
                  <td className="text-xs">{a.domain}</td>
                  <td className="text-xs text-slate-500">{a.impersonation_email}</td>
                  <td>{a.total_licenses}</td>
                  <td>{a.used_licenses ?? "—"}</td>
                  <td>
                    <span className={`badge ${freeColor(a.free_licenses)}`}>
                      {a.free_licenses ?? "—"}
                    </span>
                  </td>
                  <td>
                    <span className={`badge ${STATUS_BADGE[a.status]}`}>{a.status}</span>
                  </td>
                  <td className="text-xs text-slate-500">
                    {a.license_synced_at
                      ? new Date(a.license_synced_at).toLocaleString()
                      : "never"}
                  </td>
                  <td className="space-x-2 whitespace-nowrap text-xs">
                    <button
                      onClick={() => sync.mutate(a.id)}
                      className="text-blue-600 hover:underline"
                      disabled={sync.isPending}
                    >
                      Sync
                    </button>
                    <Link
                      to={`/admin-pools/${a.id}/edit`}
                      className="text-slate-600 hover:underline"
                    >
                      Edit
                    </Link>
                    {a.status === "active" ? (
                      <button
                        onClick={() => suspend.mutate({ id: a.id, status: "suspended" })}
                        className="text-amber-700 hover:underline"
                      >
                        Suspend
                      </button>
                    ) : a.status === "suspended" ? (
                      <button
                        onClick={() => suspend.mutate({ id: a.id, status: "active" })}
                        className="text-emerald-700 hover:underline"
                      >
                        Activate
                      </button>
                    ) : null}
                    {a.status !== "decommissioned" && (
                      <button
                        onClick={() => {
                          setDecomError(null);
                          setDecommissionTarget({ id: a.id, name: a.display_name });
                        }}
                        className="text-red-600 hover:underline"
                      >
                        Decommission
                      </button>
                    )}
                    <button
                      onClick={() => {
                        setDeleteError(null);
                        setDeleteTarget({ id: a.id, name: a.display_name });
                      }}
                      className="text-red-700 hover:underline"
                    >
                      Delete
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {list.isLoading && (
          <div className="py-8 text-center text-slate-500">Loading...</div>
        )}
        {!list.isLoading && (list.data?.items.length ?? 0) === 0 && (
          <div className="py-8 text-center text-slate-500">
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
            <p className="mt-2 text-xs text-slate-500">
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
              <p className="mt-2 text-amber-800 bg-amber-50 p-2 rounded text-xs">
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
