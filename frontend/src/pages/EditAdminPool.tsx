import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate, useParams } from "react-router-dom";
import { admins } from "../api/endpoints";

export default function EditAdminPool() {
  const { id } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const qc = useQueryClient();

  const admin = useQuery({
    queryKey: ["admin-pool", id],
    queryFn: () => admins.get(id!),
  });

  const [form, setForm] = useState({
    displayName: "",
    impersonationEmail: "",
    customerId: "",
    totalLicenses: 20,
    status: "active" as "active" | "suspended" | "decommissioned",
    skuId: "",
    notes: "",
  });
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (admin.data) {
      setForm({
        displayName: admin.data.display_name,
        impersonationEmail: admin.data.impersonation_email,
        customerId: admin.data.customer_id ?? "",
        totalLicenses: admin.data.total_licenses,
        status: admin.data.status,
        skuId: admin.data.sku_id ?? "",
        notes: "",
      });
    }
  }, [admin.data]);

  const save = useMutation({
    mutationFn: () =>
      admins.update(id!, {
        displayName: form.displayName,
        impersonationEmail: form.impersonationEmail,
        customerId: form.customerId || undefined,
        totalLicenses: Number(form.totalLicenses),
        status: form.status,
        skuId: form.skuId,
        notes: form.notes || undefined,
      }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["admin-pools"] });
      navigate("/admin-pools");
    },
    onError: (err: { response?: { data?: { message?: string } }; message: string }) => {
      setError(err.response?.data?.message ?? err.message);
    },
  });

  if (admin.isLoading) return <div className="text-text-muted">Loading...</div>;
  if (!admin.data) return <div className="text-text-muted">Not found</div>;

  return (
    <div className="flex flex-col gap-lg max-w-2xl">
      <Link
        to="/admin-pools"
        className="text-caption text-text-secondary hover:text-brand-primary inline-flex items-center gap-1 w-fit"
      >
        <span className="material-symbols-outlined text-[16px]">arrow_back</span>
        Back to admin pools
      </Link>
      <div>
        <h1 className="text-display font-display text-text-primary tracking-tight">
          Edit: {admin.data.display_name}
        </h1>
        <p className="text-body text-text-secondary mt-1">
          Domain: <code className="font-mono text-text-primary">{admin.data.domain}</code> · Primary email:{" "}
          <code className="font-mono text-text-primary">{admin.data.primary_email}</code>
        </p>
        <p className="text-caption text-text-muted">
          (Domain and primary email cannot be changed.)
        </p>
      </div>

      <form
        onSubmit={(e) => {
          e.preventDefault();
          setError(null);
          save.mutate();
        }}
        className="bg-bg-surface border border-border-base rounded-xl shadow-sm p-lg flex flex-col gap-md"
      >
        {error && (
          <div className="bg-danger-bg border border-danger/20 text-status-failed-text text-body p-md rounded-lg">
            {error}
          </div>
        )}

        <div>
          <label className="label">Display name</label>
          <input
            className="input"
            value={form.displayName}
            onChange={(e) => setForm({ ...form, displayName: e.target.value })}
          />
        </div>

        <div>
          <label className="label">Impersonation email</label>
          <input
            className="input"
            type="email"
            value={form.impersonationEmail}
            onChange={(e) => setForm({ ...form, impersonationEmail: e.target.value })}
          />
        </div>

        <div className="grid grid-cols-3 gap-4">
          <div>
            <label className="label">Total licenses</label>
            <input
              className="input"
              type="number"
              min={0}
              value={form.totalLicenses}
              onChange={(e) =>
                setForm({ ...form, totalLicenses: Number(e.target.value) })
              }
            />
          </div>
          <div>
            <label className="label">Customer ID</label>
            <input
              className="input"
              value={form.customerId}
              onChange={(e) => setForm({ ...form, customerId: e.target.value })}
            />
          </div>
          <div>
            <label className="label">Status</label>
            <select
              className="input"
              value={form.status}
              onChange={(e) =>
                setForm({ ...form, status: e.target.value as never })
              }
            >
              <option value="active">Active</option>
              <option value="suspended">Suspended</option>
              <option value="decommissioned">Decommissioned</option>
            </select>
          </div>
        </div>

        <div>
          <label className="label">Workspace SKU</label>
          <select
            className="input"
            value={form.skuId}
            onChange={(e) => setForm({ ...form, skuId: e.target.value })}
          >
            <option value="">Use system default</option>
            <option value="1010020027">Business Starter (1010020027)</option>
            <option value="1010020026">Business Standard (1010020026)</option>
            <option value="1010020025">Business Plus (1010020025)</option>
            <option value="1010020028">Enterprise Standard (1010020028)</option>
            <option value="1010020029">Enterprise Plus (1010020029)</option>
            <option value="Google-Apps-For-Business">G Suite Basic (legacy)</option>
            <option value="Google-Apps-Unlimited">G Suite Business (legacy)</option>
          </select>
        </div>

        <div>
          <label className="label">Notes</label>
          <textarea
            className="input"
            rows={2}
            value={form.notes}
            onChange={(e) => setForm({ ...form, notes: e.target.value })}
          />
        </div>

        <div className="flex justify-end gap-sm pt-md border-t border-border-base">
          <Link to="/admin-pools" className="btn-secondary">
            Cancel
          </Link>
          <button className="btn-primary" disabled={save.isPending}>
            <span className={`material-symbols-outlined text-[18px] ${save.isPending ? "spinner" : ""}`}>
              save
            </span>
            {save.isPending ? "Saving..." : "Save Changes"}
          </button>
        </div>
      </form>
    </div>
  );
}
