import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { employees } from "../api/endpoints";
import ConfirmModal from "../components/ConfirmModal";
import { usePermission } from "../hooks/usePermission";
import type { Employee } from "../api/types";

interface FormState {
  fullName: string;
  email: string;
  phone: string;
  role: string;
  joinedAt: string;
  notes: string;
  isActive: boolean;
}

const EMPTY_FORM: FormState = {
  fullName: "",
  email: "",
  phone: "",
  role: "",
  joinedAt: "",
  notes: "",
  isActive: true,
};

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
        joinedAt: form.joinedAt || undefined,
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
        joinedAt: form.joinedAt || null,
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
      joinedAt: e.joinedAt ? e.joinedAt.slice(0, 10) : "",
      notes: e.notes ?? "",
      isActive: e.isActive,
    });
    setError(null);
    setShowForm(true);
  };

  return (
    <div className="flex flex-col gap-lg max-w-5xl">
      <div className="flex items-end justify-between">
        <div>
          <h1 className="text-display font-display text-text-primary tracking-tight">
            Employees
          </h1>
          <p className="text-body text-text-secondary mt-1">
            Company directory. The "Deal Closed By" dropdown on new orders pulls from this list.
          </p>
        </div>
        {perm.isAdmin && (
          <button className="btn-primary" onClick={openCreate}>
            <span className="material-symbols-outlined text-[18px]">person_add</span>
            Add Employee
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
            placeholder="Search by name, email, or role..."
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
        </div>
      </div>

      <div className="bg-bg-surface border border-border-base rounded-xl shadow-sm overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse">
            <thead className="bg-bg-muted text-label text-text-secondary">
              <tr>
                <th className="px-md py-sm font-medium">Name</th>
                <th className="px-md py-sm font-medium">Email</th>
                <th className="px-md py-sm font-medium">Role</th>
                <th className="px-md py-sm font-medium">Phone</th>
                <th className="px-md py-sm font-medium">Joined</th>
                <th className="px-md py-sm font-medium">Status</th>
                {perm.isAdmin && (
                  <th className="px-md py-sm font-medium text-right">Actions</th>
                )}
              </tr>
            </thead>
            <tbody className="text-body text-text-primary divide-y divide-border-base">
              {list.data?.items.map((e) => (
                <tr key={e.id} className="hover:bg-bg-app transition-colors">
                  <td className="px-md py-sm font-medium">{e.fullName}</td>
                  <td className="px-md py-sm font-mono text-[13px] text-text-secondary">
                    {e.email}
                  </td>
                  <td className="px-md py-sm text-caption">{e.role ?? "—"}</td>
                  <td className="px-md py-sm text-caption text-text-muted">
                    {e.phone ?? "—"}
                  </td>
                  <td className="px-md py-sm text-caption text-text-muted">
                    {e.joinedAt ? new Date(e.joinedAt).toLocaleDateString() : "—"}
                  </td>
                  <td className="px-md py-sm">
                    <span
                      className={`inline-flex items-center px-2 py-0.5 rounded text-caption border ${
                        e.isActive
                          ? "bg-success-bg text-status-active-text border-success/20"
                          : "bg-bg-muted text-text-muted border-border-base"
                      }`}
                    >
                      {e.isActive ? "active" : "inactive"}
                    </span>
                  </td>
                  {perm.isAdmin && (
                    <td className="px-md py-sm text-right">
                      <div className="inline-flex items-center gap-sm">
                        <button
                          className="text-brand-primary hover:text-brand-primary-hover hover:underline text-caption"
                          onClick={() => openEdit(e)}
                        >
                          Edit
                        </button>
                        {perm.isSuperAdmin && (
                          <button
                            className="text-danger hover:underline text-caption"
                            onClick={() => setConfirmDelete(e)}
                          >
                            Delete
                          </button>
                        )}
                      </div>
                    </td>
                  )}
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
            No employees yet. Add your first one to get started.
          </div>
        )}
      </div>

      {showForm && (
        <div className="fixed inset-0 bg-text-primary/50 flex items-center justify-center z-50 p-md">
          <div className="bg-bg-surface rounded-xl shadow-xl max-w-lg w-full p-lg">
            <h2 className="text-h3 font-h3 text-text-primary mb-md">
              {editingId ? "Edit Employee" : "Add Employee"}
            </h2>
            {error && (
              <div className="bg-danger-bg border border-danger/20 text-status-failed-text text-body p-sm rounded-lg mb-md">
                {error}
              </div>
            )}
            <div className="grid grid-cols-2 gap-sm">
              <div className="col-span-2">
                <label className="label">Full name *</label>
                <input
                  className="input"
                  required
                  value={form.fullName}
                  onChange={(e) => setForm({ ...form, fullName: e.target.value })}
                />
              </div>
              <div className="col-span-2">
                <label className="label">Email *</label>
                <input
                  className="input"
                  type="email"
                  required
                  value={form.email}
                  onChange={(e) => setForm({ ...form, email: e.target.value })}
                />
              </div>
              <div>
                <label className="label">Role</label>
                <input
                  className="input"
                  placeholder="e.g. Sales, Support"
                  value={form.role}
                  onChange={(e) => setForm({ ...form, role: e.target.value })}
                />
              </div>
              <div>
                <label className="label">Phone</label>
                <input
                  className="input"
                  value={form.phone}
                  onChange={(e) => setForm({ ...form, phone: e.target.value })}
                />
              </div>
              <div>
                <label className="label">Joined date</label>
                <input
                  className="input"
                  type="date"
                  value={form.joinedAt}
                  onChange={(e) => setForm({ ...form, joinedAt: e.target.value })}
                />
              </div>
              {editingId && (
                <div className="flex items-end">
                  <label className="flex items-center gap-2 text-body text-text-primary">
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
                <label className="label">Notes</label>
                <textarea
                  className="input"
                  rows={2}
                  value={form.notes}
                  onChange={(e) => setForm({ ...form, notes: e.target.value })}
                />
              </div>
            </div>
            <div className="flex justify-end gap-sm mt-lg">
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
                  ? "Saving..."
                  : editingId
                    ? "Save Changes"
                    : "Add Employee"}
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
