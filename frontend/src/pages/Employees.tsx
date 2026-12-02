import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { employees } from "../api/endpoints";
import ConfirmModal from "../components/ConfirmModal";
import PageHeader from "../components/PageHeader";
import RowActionsMenu from "../components/RowActionsMenu";
import StatusDot from "../components/StatusDot";
import { usePermission } from "../hooks/usePermission";
import { formatDateStrict } from "../lib/format";
import type { Employee } from "../api/types";

interface FormState {
  fullName: string;
  email: string;
  phone: string;
  role: string;
  notes: string;
  isActive: boolean;
}

const EMPTY_FORM: FormState = {
  fullName: "",
  email: "",
  phone: "",
  role: "",
  notes: "",
  isActive: true,
};

// Job-role labels (not login permissions — login is managed on the Staff page).
const ROLE_OPTIONS = ["Sales", "Support", "Manager", "Admin", "Developer"];

const TH = "px-4 py-2.5 font-medium";
const TD = "px-4 py-2.5";

export default function Employees() {
  const qc = useQueryClient();
  const perm = usePermission();
  const [search, setSearch] = useState("");
  const [showForm, setShowForm] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [form, setForm] = useState<FormState>(EMPTY_FORM);
  const [error, setError] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<Employee | null>(null);

  const list = useQuery({
    queryKey: ["employees", search],
    queryFn: () => employees.list({ search }),
  });

  const onError = (err: { response?: { data?: { message?: string } }; message: string }) =>
    setError(err.response?.data?.message ?? err.message);

  const createMut = useMutation({
    mutationFn: () =>
      employees.create({
        fullName: form.fullName,
        email: form.email,
        phone: form.phone || undefined,
        role: form.role || undefined,
        notes: form.notes || undefined,
      }),
    onSuccess: () => {
      setShowForm(false);
      setForm(EMPTY_FORM);
      setError(null);
      qc.invalidateQueries({ queryKey: ["employees"] });
    },
    onError,
  });

  const updateMut = useMutation({
    mutationFn: () =>
      employees.update(editingId!, {
        fullName: form.fullName,
        email: form.email,
        phone: form.phone || null,
        role: form.role || null,
        notes: form.notes || null,
        isActive: form.isActive,
      }),
    onSuccess: () => {
      setShowForm(false);
      setEditingId(null);
      setForm(EMPTY_FORM);
      setError(null);
      qc.invalidateQueries({ queryKey: ["employees"] });
    },
    onError,
  });

  const deleteMut = useMutation({
    mutationFn: (id: string) => employees.delete(id),
    onSuccess: () => {
      setConfirmDelete(null);
      qc.invalidateQueries({ queryKey: ["employees"] });
    },
    onError,
  });

  const openCreate = () => {
    setEditingId(null);
    setForm(EMPTY_FORM);
    setError(null);
    setShowForm(true);
  };

  const openEdit = (e: Employee) => {
    setEditingId(e.id);
    setForm({
      fullName: e.fullName,
      email: e.email,
      phone: e.phone ?? "",
      role: e.role ?? "",
      notes: e.notes ?? "",
      isActive: e.isActive,
    });
    setError(null);
    setShowForm(true);
  };

  const count = list.data?.items.length ?? 0;

  return (
    <div>
      <PageHeader
        title="Employees"
        subtitle="The company directory; “Deal closed by” on new orders picks from this list"
        actions={
          perm.isAdmin && (
            <button className="btn-primary" onClick={openCreate}>
              Add employee
            </button>
          )
        }
      />

      <div className="overflow-hidden rounded-xl border border-border-base bg-bg-surface">
        <div className="flex flex-wrap items-center gap-3 border-b border-border-base px-4 py-3">
          <div className="relative w-full max-w-sm">
            <span className="material-symbols-outlined pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-text-muted">
              search
            </span>
            <input
              className="input pl-9"
              placeholder="Search by name, email or role"
              aria-label="Search employees"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
          </div>
          {list.data && (
            <span className="ml-auto text-caption tabular-nums text-text-muted">
              {count.toLocaleString()} {count === 1 ? "employee" : "employees"}
            </span>
          )}
        </div>
        <div className="relative overflow-x-auto">
          <table className="dense-table w-full border-collapse text-left">
            <thead className="border-b border-border-base bg-bg-muted text-[12px] text-text-secondary">
              <tr>
                <th className={TH}>Name</th>
                <th className={TH}>Email</th>
                <th className={TH}>Role</th>
                <th className={TH}>Phone</th>
                <th className={TH}>Joined</th>
                <th className={TH}>Status</th>
                {perm.isAdmin && (
                  <th className={`${TH} w-px`}>
                    <span className="sr-only">Actions</span>
                  </th>
                )}
              </tr>
            </thead>
            <tbody className="divide-y divide-border-base text-body text-text-primary">
              {list.data?.items.map((e) => (
                <tr key={e.id} className="transition-colors duration-150 ease-out hover:bg-bg-muted/60">
                  <td className={`${TD} font-medium`}>{e.fullName}</td>
                  <td className={`${TD} font-mono text-[13px] text-text-secondary`}>{e.email}</td>
                  <td className={TD}>{e.role ?? <span className="text-text-muted">—</span>}</td>
                  <td className={`${TD} whitespace-nowrap text-[13px] tabular-nums text-text-secondary`}>
                    {e.phone ?? <span className="text-text-muted">—</span>}
                  </td>
                  <td className={`${TD} whitespace-nowrap text-[13px] tabular-nums text-text-muted`}>
                    {e.joinedAt ? formatDateStrict(e.joinedAt) : "—"}
                  </td>
                  <td className={TD}>
                    {e.isActive ? (
                      <StatusDot tone="success">Active</StatusDot>
                    ) : (
                      <StatusDot tone="neutral" className="text-text-muted">
                        Inactive
                      </StatusDot>
                    )}
                  </td>
                  {perm.isAdmin && (
                    <td className={`${TD} !py-0.5`}>
                      <div className="flex justify-end">
                        <RowActionsMenu
                          ariaLabel={`Actions for ${e.fullName}`}
                          actions={[
                            { label: "Edit", icon: "edit", onClick: () => openEdit(e) },
                            ...(perm.isSuperAdmin
                              ? [
                                  {
                                    label: "Delete",
                                    icon: "delete",
                                    tone: "danger" as const,
                                    onClick: () => setConfirmDelete(e),
                                  },
                                ]
                              : []),
                          ]}
                        />
                      </div>
                    </td>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {list.isLoading && (
          <div className="py-10 text-center text-body text-text-muted">Loading employees…</div>
        )}
        {!list.isLoading && (list.data?.items.length ?? 0) === 0 && (
          <div className="py-10 text-center">
            <div className="text-body text-text-primary">
              {search ? "No employees match this search" : "No employees yet"}
            </div>
            {!search && perm.isAdmin && (
              <div className="mt-1 text-[13px] text-text-muted">
                Add the people who close deals, so new orders can credit them
              </div>
            )}
          </div>
        )}
      </div>

      {showForm && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-text-primary/40 p-4">
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="employee-form-title"
            className="w-full max-w-lg rounded-xl border border-border-base bg-bg-surface p-6 shadow-[0_8px_24px_rgba(14,20,28,0.08)]"
          >
            <h2 id="employee-form-title" className="text-h3 text-text-primary">
              {editingId ? "Edit employee" : "Add employee"}
            </h2>
            {error && (
              <div className="mt-4 rounded-lg border border-danger/20 bg-danger-bg px-3 py-2.5 text-body text-status-failed-text">
                {error}
              </div>
            )}
            <div className="mt-5 grid grid-cols-2 gap-x-3 gap-y-4">
              <div className="col-span-2">
                <label htmlFor="emp-name" className="label">
                  Full name
                  <span className="req" aria-hidden>*</span>
                </label>
                <input
                  id="emp-name"
                  className="input"
                  required
                  value={form.fullName}
                  onChange={(e) => setForm({ ...form, fullName: e.target.value })}
                />
              </div>
              <div className="col-span-2">
                <label htmlFor="emp-email" className="label">
                  Email
                  <span className="req" aria-hidden>*</span>
                </label>
                <input
                  id="emp-email"
                  className="input"
                  type="email"
                  required
                  value={form.email}
                  onChange={(e) => setForm({ ...form, email: e.target.value })}
                />
              </div>
              <div>
                <label htmlFor="emp-role" className="label">
                  Role <span className="font-normal text-text-muted">(optional)</span>
                </label>
                <select
                  id="emp-role"
                  className="input"
                  value={form.role}
                  onChange={(e) => setForm({ ...form, role: e.target.value })}
                >
                  <option value="">Select a role</option>
                  {form.role && !ROLE_OPTIONS.includes(form.role) && (
                    <option value={form.role}>{form.role}</option>
                  )}
                  {ROLE_OPTIONS.map((r) => (
                    <option key={r} value={r}>
                      {r}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label htmlFor="emp-phone" className="label">
                  Phone <span className="font-normal text-text-muted">(optional)</span>
                </label>
                <input
                  id="emp-phone"
                  className="input"
                  type="tel"
                  value={form.phone}
                  onChange={(e) => setForm({ ...form, phone: e.target.value })}
                />
              </div>
              {editingId && (
                <div className="col-span-2">
                  <label className="inline-flex items-center gap-2 text-body text-text-primary">
                    <input
                      type="checkbox"
                      checked={form.isActive}
                      onChange={(e) => setForm({ ...form, isActive: e.target.checked })}
                      className="accent-brand-primary"
                    />
                    Active
                  </label>
                </div>
              )}
              <div className="col-span-2">
                <label htmlFor="emp-notes" className="label">
                  Notes <span className="font-normal text-text-muted">(optional)</span>
                </label>
                <textarea
                  id="emp-notes"
                  className="input"
                  rows={2}
                  value={form.notes}
                  onChange={(e) => setForm({ ...form, notes: e.target.value })}
                />
              </div>
            </div>
            <div className="mt-6 flex justify-end gap-2">
              <button
                className="btn-secondary"
                onClick={() => {
                  setShowForm(false);
                  setEditingId(null);
                  setError(null);
                }}
              >
                Cancel
              </button>
              <button
                className="btn-primary"
                onClick={() => (editingId ? updateMut.mutate() : createMut.mutate())}
                disabled={
                  !form.fullName || !form.email || createMut.isPending || updateMut.isPending
                }
              >
                {createMut.isPending || updateMut.isPending
                  ? "Saving…"
                  : editingId
                    ? "Save changes"
                    : "Add employee"}
              </button>
            </div>
          </div>
        </div>
      )}

      <ConfirmModal
        open={confirmDelete !== null}
        title={`Delete ${confirmDelete?.fullName}?`}
        message={<p>This permanently removes the employee. Their email cannot be re-added.</p>}
        confirmLabel="Delete"
        busy={deleteMut.isPending}
        errorMessage={error}
        onConfirm={() => {
          if (confirmDelete) deleteMut.mutate(confirmDelete.id);
        }}
        onClose={() => setConfirmDelete(null)}
      />
    </div>
  );
}
