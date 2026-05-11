import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { auth, staff } from "../api/endpoints";
import ConfirmModal from "../components/ConfirmModal";
import type { StaffRole, StaffUser } from "../api/types";

const ROLE_BADGE: Record<StaffRole, string> = {
  super_admin: "bg-info-bg text-status-pending-text border-info/20",
  admin: "bg-brand-primary/10 text-brand-primary border-brand-primary/20",
  support: "bg-success-bg text-status-active-text border-success/20",
  read_only: "bg-bg-muted text-text-secondary border-border-base",
};

export default function Staff() {
  const qc = useQueryClient();
  const [search, setSearch] = useState("");
  const [showAdd, setShowAdd] = useState(false);
  const [addForm, setAddForm] = useState({
    email: "",
    fullName: "",
    role: "support" as StaffRole,
  });
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editForm, setEditForm] = useState<{ role: StaffRole; isActive: boolean }>({
    role: "support",
    isActive: true,
  });
  const [confirmDeactivate, setConfirmDeactivate] = useState<StaffUser | null>(null);
  const [error, setError] = useState<string | null>(null);

  const me = useQuery({ queryKey: ["me"], queryFn: auth.me });
  const list = useQuery({
    queryKey: ["staff", search],
    queryFn: () => staff.list({ search }),
  });

  const isSuperAdmin = me.data?.role === "super_admin";

  const onError = (err: { response?: { data?: { message?: string } }; message: string }) =>
    setError(err.response?.data?.message ?? err.message);

  const createMut = useMutation({
    mutationFn: () =>
      staff.create({
        email: addForm.email.trim().toLowerCase(),
        fullName: addForm.fullName.trim() || undefined,
        role: addForm.role,
      }),
    onSuccess: () => {
      setShowAdd(false);
      setAddForm({ email: "", fullName: "", role: "support" });
      setError(null);
      qc.invalidateQueries({ queryKey: ["staff"] });
    },
    onError,
  });

  const updateMut = useMutation({
    mutationFn: ({ id, role, isActive }: { id: string; role: StaffRole; isActive: boolean }) =>
      staff.update(id, { role, isActive }),
    onSuccess: () => {
      setEditingId(null);
      setError(null);
      qc.invalidateQueries({ queryKey: ["staff"] });
    },
    onError,
  });

  const deactivateMut = useMutation({
    mutationFn: (id: string) => staff.deactivate(id),
    onSuccess: () => {
      setConfirmDeactivate(null);
      setError(null);
      qc.invalidateQueries({ queryKey: ["staff"] });
    },
    onError,
  });

  return (
    <div className="flex flex-col gap-lg max-w-5xl">
      <div className="flex items-end justify-between">
        <div>
          <h1 className="text-display font-display text-text-primary tracking-tight">
            Staff Management
          </h1>
          <p className="text-body text-text-secondary mt-1">
            Add team members, manage their roles, and disable accounts. Only{" "}
            <code className="font-mono text-text-primary">super_admin</code> can make changes.
          </p>
        </div>
        {isSuperAdmin && (
          <button
            className="btn-primary"
            onClick={() => {
              setShowAdd(true);
              setError(null);
            }}
          >
            <span className="material-symbols-outlined text-[18px]">person_add</span>
            Add Staff
          </button>
        )}
      </div>

      <div className="bg-bg-surface border border-border-base rounded-xl shadow-sm p-md">
        <div className="relative">
          <span className="material-symbols-outlined absolute left-3 top-1/2 -translate-y-1/2 text-text-muted text-[18px]">
            search
          </span>
          <input
            className="w-full pl-10 pr-4 py-2 bg-bg-surface border border-border-base rounded text-body focus:outline-none focus:ring-2 focus:ring-brand-primary/20 focus:border-brand-primary"
            placeholder="Search by email or name..."
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
        </div>
      </div>

      {error && !showAdd && !editingId && !confirmDeactivate && (
        <div className="bg-danger-bg border border-danger/20 text-status-failed-text text-body p-md rounded-lg">
          {error}
        </div>
      )}

      <div className="bg-bg-surface border border-border-base rounded-xl shadow-sm overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse">
            <thead className="bg-bg-muted text-label text-text-secondary">
              <tr>
                <th className="px-md py-sm font-medium">Email</th>
                <th className="px-md py-sm font-medium">Name</th>
                <th className="px-md py-sm font-medium">Role</th>
                <th className="px-md py-sm font-medium">Active</th>
                <th className="px-md py-sm font-medium">Last Login</th>
                <th className="px-md py-sm font-medium">Created</th>
                {isSuperAdmin && <th className="px-md py-sm font-medium text-right">Actions</th>}
              </tr>
            </thead>
            <tbody className="text-body text-text-primary divide-y divide-border-base">
              {list.data?.items.map((s) => {
                const isSelf = s.id === me.data?.sub;
                const isEditing = editingId === s.id;
                return (
                  <tr key={s.id} className="hover:bg-bg-app transition-colors">
                    <td className="px-md py-sm font-medium">
                      {s.email}{" "}
                      {isSelf && <span className="text-caption text-text-muted">(you)</span>}
                    </td>
                    <td className="px-md py-sm">{s.fullName ?? "—"}</td>
                    <td className="px-md py-sm">
                      {isEditing ? (
                        <select
                          className="input text-caption"
                          value={editForm.role}
                          onChange={(e) =>
                            setEditForm({ ...editForm, role: e.target.value as StaffRole })
                          }
                        >
                          <option value="super_admin">super_admin</option>
                          <option value="admin">admin</option>
                          <option value="support">support</option>
                          <option value="read_only">read_only</option>
                        </select>
                      ) : (
                        <span
                          className={`inline-flex items-center px-2 py-0.5 rounded text-caption border ${ROLE_BADGE[s.role]}`}
                        >
                          {s.role}
                        </span>
                      )}
                    </td>
                    <td className="px-md py-sm">
                      {isEditing ? (
                        <input
                          type="checkbox"
                          checked={editForm.isActive}
                          onChange={(e) =>
                            setEditForm({ ...editForm, isActive: e.target.checked })
                          }
                        />
                      ) : (
                        <span
                          className={`inline-flex items-center px-2 py-0.5 rounded text-caption border ${
                            s.isActive
                              ? "bg-success-bg text-status-active-text border-success/20"
                              : "bg-bg-muted text-text-muted border-border-base"
                          }`}
                        >
                          {s.isActive ? "active" : "inactive"}
                        </span>
                      )}
                    </td>
                    <td className="px-md py-sm text-caption text-text-muted">
                      {s.lastLoginAt ? new Date(s.lastLoginAt).toLocaleString() : "never"}
                    </td>
                    <td className="px-md py-sm text-caption text-text-muted">
                      {new Date(s.createdAt).toLocaleDateString()}
                    </td>
                    {isSuperAdmin && (
                      <td className="px-md py-sm text-caption text-right whitespace-nowrap">
                        {isEditing ? (
                          <div className="inline-flex items-center gap-sm">
                            <button
                              className="text-brand-primary hover:text-brand-primary-hover hover:underline"
                              onClick={() =>
                                updateMut.mutate({
                                  id: s.id,
                                  role: editForm.role,
                                  isActive: editForm.isActive,
                                })
                              }
                              disabled={updateMut.isPending}
                            >
                              Save
                            </button>
                            <button
                              className="text-text-muted hover:text-text-primary hover:underline"
                              onClick={() => {
                                setEditingId(null);
                                setError(null);
                              }}
                            >
                              Cancel
                            </button>
                          </div>
                        ) : (
                          <div className="inline-flex items-center gap-sm">
                            <button
                              className="text-brand-primary hover:text-brand-primary-hover hover:underline"
                              onClick={() => {
                                setEditingId(s.id);
                                setEditForm({ role: s.role, isActive: s.isActive });
                                setError(null);
                              }}
                            >
                              Edit
                            </button>
                            {s.isActive && (
                              <button
                                className="text-danger hover:underline"
                                onClick={() => {
                                  setConfirmDeactivate(s);
                                  setError(null);
                                }}
                              >
                                Deactivate
                              </button>
                            )}
                          </div>
                        )}
                      </td>
                    )}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        {list.isLoading && (
          <div className="py-xl text-center text-text-muted">Loading...</div>
        )}
      </div>

      {showAdd && (
        <div className="fixed inset-0 bg-text-primary/50 flex items-center justify-center z-50 p-md">
          <div className="bg-bg-surface rounded-xl shadow-xl max-w-md w-full p-lg">
            <h2 className="text-h3 font-h3 text-text-primary mb-1">Add Staff Member</h2>
            <p className="text-caption text-text-muted mb-md">
              The person will be able to sign in with their Google account once added.
            </p>
            {error && (
              <div className="bg-danger-bg border border-danger/20 text-status-failed-text text-body p-sm rounded-lg mb-md">
                {error}
              </div>
            )}
            <div className="flex flex-col gap-sm">
              <div>
                <label className="label">Google email *</label>
                <input
                  className="input"
                  type="email"
                  required
                  placeholder="person@yourcompany.com"
                  value={addForm.email}
                  onChange={(e) => setAddForm({ ...addForm, email: e.target.value })}
                />
              </div>
              <div>
                <label className="label">Full name</label>
                <input
                  className="input"
                  value={addForm.fullName}
                  onChange={(e) => setAddForm({ ...addForm, fullName: e.target.value })}
                />
              </div>
              <div>
                <label className="label">Role *</label>
                <select
                  className="input"
                  value={addForm.role}
                  onChange={(e) => setAddForm({ ...addForm, role: e.target.value as StaffRole })}
                >
                  <option value="read_only">read_only — view dashboards only</option>
                  <option value="support">support — provision/cancel users</option>
                  <option value="admin">admin — full ops, no admin pool mgmt</option>
                  <option value="super_admin">super_admin — full system access</option>
                </select>
              </div>
            </div>
            <div className="flex justify-end gap-sm mt-lg">
              <button
                className="btn-secondary"
                onClick={() => {
                  setShowAdd(false);
                  setError(null);
                }}
              >
                Cancel
              </button>
              <button
                className="btn-primary"
                onClick={() => createMut.mutate()}
                disabled={!addForm.email || createMut.isPending}
              >
                {createMut.isPending ? "Adding..." : "Add Staff"}
              </button>
            </div>
          </div>
        </div>
      )}

      <ConfirmModal
        open={confirmDeactivate !== null}
        title={`Deactivate ${confirmDeactivate?.email}?`}
        message={
          <p>They won't be able to sign in until reactivated. Their audit history is preserved.</p>
        }
        confirmLabel="Deactivate"
        busy={deactivateMut.isPending}
        errorMessage={error}
        onConfirm={() => {
          if (confirmDeactivate) deactivateMut.mutate(confirmDeactivate.id);
        }}
        onClose={() => {
          setConfirmDeactivate(null);
          setError(null);
        }}
      />
    </div>
  );
}
