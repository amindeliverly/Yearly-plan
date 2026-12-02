import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { auth, staff } from "../api/endpoints";
import ConfirmModal from "../components/ConfirmModal";
import PageHeader from "../components/PageHeader";
import RowActionsMenu from "../components/RowActionsMenu";
import StatusDot from "../components/StatusDot";
import { formatDateStrict, formatDateTimeStrict } from "../lib/format";
import type { StaffRole, StaffUser } from "../api/types";

const ROLE_LABEL: Record<StaffRole, string> = {
  super_admin: "Super admin",
  admin: "Admin",
  support: "Support",
  read_only: "Read only",
};

const TH = "px-4 py-2.5 font-medium";
const TD = "px-4 py-2.5";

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

  const count = list.data?.items.length ?? 0;

  return (
    <div>
      <PageHeader
        title="Staff"
        subtitle="Who can sign in to the console and with which role; only super admins can change this"
        actions={
          isSuperAdmin && (
            <button
              className="btn-primary"
              onClick={() => {
                setShowAdd(true);
                setError(null);
              }}
            >
              Add staff
            </button>
          )
        }
      />

      {error && !showAdd && !editingId && !confirmDeactivate && (
        <div className="mb-4 rounded-lg border border-danger/20 bg-danger-bg px-3 py-2.5 text-body text-status-failed-text">
          {error}
        </div>
      )}

      <div className="overflow-hidden rounded-xl border border-border-base bg-bg-surface">
        <div className="flex flex-wrap items-center gap-3 border-b border-border-base px-4 py-3">
          <div className="relative w-full max-w-sm">
            <span className="material-symbols-outlined pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-text-muted">
              search
            </span>
            <input
              className="input pl-9"
              placeholder="Search by email or name"
              aria-label="Search staff"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
          </div>
          {list.data && (
            <span className="ml-auto text-caption tabular-nums text-text-muted">
              {count.toLocaleString()} {count === 1 ? "person" : "people"}
            </span>
          )}
        </div>
        <div className="relative overflow-x-auto">
          <table className="dense-table w-full border-collapse text-left">
            <thead className="border-b border-border-base bg-bg-muted text-[12px] text-text-secondary">
              <tr>
                <th className={TH}>Email</th>
                <th className={TH}>Name</th>
                <th className={TH}>Role</th>
                <th className={TH}>Status</th>
                <th className={TH}>Last sign-in</th>
                <th className={TH}>Added</th>
                {isSuperAdmin && (
                  <th className={`${TH} w-px`}>
                    <span className="sr-only">Actions</span>
                  </th>
                )}
              </tr>
            </thead>
            <tbody className="divide-y divide-border-base text-body text-text-primary">
              {list.data?.items.map((s) => {
                const isSelf = s.id === me.data?.sub;
                const isEditing = editingId === s.id;
                return (
                  <tr
                    key={s.id}
                    className={`transition-colors duration-150 ease-out ${
                      isEditing ? "bg-brand-soft/50" : "hover:bg-bg-muted/60"
                    }`}
                  >
                    <td className={TD}>
                      <span className="font-medium">{s.email}</span>
                      {isSelf && <span className="ml-1.5 text-caption text-text-muted">(you)</span>}
                    </td>
                    <td className={TD}>
                      {s.fullName ?? <span className="text-text-muted">—</span>}
                    </td>
                    <td className={TD}>
                      {isEditing ? (
                        <select
                          className="input h-7 w-40 py-0 text-[13px]"
                          aria-label="Role"
                          value={editForm.role}
                          onChange={(e) =>
                            setEditForm({ ...editForm, role: e.target.value as StaffRole })
                          }
                        >
                          <option value="super_admin">Super admin</option>
                          <option value="admin">Admin</option>
                          <option value="support">Support</option>
                          <option value="read_only">Read only</option>
                        </select>
                      ) : (
                        ROLE_LABEL[s.role] ?? s.role
                      )}
                    </td>
                    <td className={TD}>
                      {isEditing ? (
                        <label className="inline-flex items-center gap-2 text-[13px] text-text-primary">
                          <input
                            type="checkbox"
                            className="accent-brand-primary"
                            checked={editForm.isActive}
                            onChange={(e) =>
                              setEditForm({ ...editForm, isActive: e.target.checked })
                            }
                          />
                          Active
                        </label>
                      ) : s.isActive ? (
                        <StatusDot tone="success">Active</StatusDot>
                      ) : (
                        <StatusDot tone="neutral" className="text-text-muted">
                          Inactive
                        </StatusDot>
                      )}
                    </td>
                    <td className={`${TD} whitespace-nowrap text-[13px] tabular-nums text-text-muted`}>
                      {s.lastLoginAt ? formatDateTimeStrict(s.lastLoginAt) : "Never"}
                    </td>
                    <td className={`${TD} whitespace-nowrap text-[13px] tabular-nums text-text-muted`}>
                      {formatDateStrict(s.createdAt)}
                    </td>
                    {isSuperAdmin && (
                      <td className={`${TD} !py-0.5 whitespace-nowrap`}>
                        <div className="flex justify-end">
                          {isEditing ? (
                            <div className="inline-flex items-center gap-1">
                              <button
                                className="h-7 rounded-lg px-2.5 text-[13px] font-medium text-brand-primary transition-colors duration-150 ease-out hover:bg-brand-soft disabled:opacity-50"
                                onClick={() =>
                                  updateMut.mutate({
                                    id: s.id,
                                    role: editForm.role,
                                    isActive: editForm.isActive,
                                  })
                                }
                                disabled={updateMut.isPending}
                              >
                                {updateMut.isPending ? "Saving…" : "Save"}
                              </button>
                              <button
                                className="h-7 rounded-lg px-2.5 text-[13px] text-text-secondary transition-colors duration-150 ease-out hover:bg-bg-muted hover:text-text-primary"
                                onClick={() => {
                                  setEditingId(null);
                                  setError(null);
                                }}
                              >
                                Cancel
                              </button>
                            </div>
                          ) : (
                            <RowActionsMenu
                              ariaLabel={`Actions for ${s.email}`}
                              actions={[
                                {
                                  label: "Edit role or status",
                                  icon: "edit",
                                  onClick: () => {
                                    setEditingId(s.id);
                                    setEditForm({ role: s.role, isActive: s.isActive });
                                    setError(null);
                                  },
                                },
                                ...(s.isActive
                                  ? [
                                      {
                                        label: "Deactivate",
                                        icon: "person_off",
                                        tone: "danger" as const,
                                        onClick: () => {
                                          setConfirmDeactivate(s);
                                          setError(null);
                                        },
                                      },
                                    ]
                                  : []),
                              ]}
                            />
                          )}
                        </div>
                      </td>
                    )}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        {list.isLoading && <div className="py-10 text-center text-body text-text-muted">Loading staff…</div>}
        {list.isSuccess && count === 0 && (
          <div className="py-10 text-center text-body text-text-muted">
            {search ? "No staff match this search" : "No staff yet"}
          </div>
        )}
      </div>

      {showAdd && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-text-primary/40 p-4">
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="add-staff-title"
            className="w-full max-w-md rounded-xl border border-border-base bg-bg-surface p-6 shadow-[0_8px_24px_rgba(14,20,28,0.08)]"
          >
            <h2 id="add-staff-title" className="text-h3 text-text-primary">
              Add staff member
            </h2>
            <p className="mt-1 text-[13px] text-text-secondary">
              They can sign in with this Google account once added
            </p>
            {error && (
              <div className="mt-4 rounded-lg border border-danger/20 bg-danger-bg px-3 py-2.5 text-body text-status-failed-text">
                {error}
              </div>
            )}
            <div className="mt-5 flex flex-col gap-4">
              <div>
                <label htmlFor="staff-email" className="label">
                  Google email
                  <span className="req" aria-hidden>*</span>
                </label>
                <input
                  id="staff-email"
                  className="input"
                  type="email"
                  required
                  placeholder="person@yourcompany.com"
                  value={addForm.email}
                  onChange={(e) => setAddForm({ ...addForm, email: e.target.value })}
                />
              </div>
              <div>
                <label htmlFor="staff-name" className="label">
                  Full name <span className="font-normal text-text-muted">(optional)</span>
                </label>
                <input
                  id="staff-name"
                  className="input"
                  value={addForm.fullName}
                  onChange={(e) => setAddForm({ ...addForm, fullName: e.target.value })}
                />
              </div>
              <div>
                <label htmlFor="staff-role" className="label">
                  Role
                  <span className="req" aria-hidden>*</span>
                </label>
                <select
                  id="staff-role"
                  className="input"
                  value={addForm.role}
                  onChange={(e) => setAddForm({ ...addForm, role: e.target.value as StaffRole })}
                >
                  <option value="read_only">Read only — view dashboards only</option>
                  <option value="support">Support — provision and cancel users</option>
                  <option value="admin">Admin — full operations, including admin pools</option>
                  <option value="super_admin">Super admin — full system access, including staff</option>
                </select>
              </div>
            </div>
            <div className="mt-6 flex justify-end gap-2">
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
                {createMut.isPending ? "Adding…" : "Add staff"}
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
