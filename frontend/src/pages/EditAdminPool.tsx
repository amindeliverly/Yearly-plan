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

  if (admin.isLoading) return <div>Loading...</div>;
  if (!admin.data) return <div>Not found</div>;

  return (
    <div className="max-w-2xl">
      <Link to="/admin-pools" className="text-blue-600 text-sm hover:underline">
        ← Back to admin pools
      </Link>
      <h1 className="text-2xl font-semibold mt-2 mb-2">Edit: {admin.data.display_name}</h1>
      <p className="text-sm text-slate-500 mb-6">
        Domain: <code>{admin.data.domain}</code> · Primary email: <code>{admin.data.primary_email}</code>
        <br />
        <span className="text-xs">(Domain and primary email cannot be changed.)</span>
      </p>

      <form
        onSubmit={(e) => {
          e.preventDefault();
          setError(null);
          save.mutate();
        }}
        className="card space-y-4"
      >
        {error && <div className="bg-red-50 text-red-700 text-sm p-3 rounded">{error}</div>}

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

        <div className="flex justify-end gap-3 pt-4 border-t border-slate-200">
          <Link to="/admin-pools" className="btn-secondary">
            Cancel
          </Link>
          <button className="btn-primary" disabled={save.isPending}>
            {save.isPending ? "Saving..." : "Save Changes"}
          </button>
        </div>
      </form>
    </div>
  );
}
