import { useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Link, useNavigate } from "react-router-dom";
import { admins, provisioning } from "../api/endpoints";

export default function NewClient() {
  const navigate = useNavigate();
  const [form, setForm] = useState({
    fullName: "",
    email: "",
    primaryDomain: "",
    companyName: "",
    phone: "",
    subscriptionType: "Google Workspace Business Starter",
    seatsPurchased: 1,
    costPerSeat: 0,
    billingCycle: "yearly" as "yearly" | "monthly",
  });
  const [error, setError] = useState<string | null>(null);

  const next = useQuery({
    queryKey: ["admins-best"],
    queryFn: () => admins.list({ orderBy: "free_licenses_desc", limit: 1, status: "active" }),
  });
  const bestAdmin = next.data?.items?.[0];

  const submit = useMutation({
    mutationFn: provisioning.provision,
    onSuccess: (data) => {
      navigate(`/jobs/${data.jobId}`);
    },
    onError: (err: { response?: { data?: { message?: string } }; message: string }) => {
      setError(err?.response?.data?.message ?? err.message);
    },
  });

  const onSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    submit.mutate({
      ...form,
      email: form.email.toLowerCase(),
      primaryDomain: form.primaryDomain.toLowerCase(),
    });
  };

  return (
    <div className="max-w-4xl">
      <h1 className="text-2xl font-semibold mb-6">New Client</h1>

      {bestAdmin && (
        <div className="card mb-6 bg-blue-50 border-blue-200">
          <div className="text-sm text-slate-600">Will be provisioned in:</div>
          <div className="font-semibold">
            {bestAdmin.display_name} <span className="text-slate-500">({bestAdmin.domain})</span>
          </div>
          <div className="text-sm text-emerald-700">
            {bestAdmin.free_licenses ?? bestAdmin.total_licenses} free licenses available
          </div>
        </div>
      )}

      <form onSubmit={onSubmit} className="card space-y-4">
        {error && <div className="bg-red-50 text-red-700 text-sm p-3 rounded">{error}</div>}

        <div className="grid grid-cols-2 gap-4">
          <div>
            <label className="label">Full name *</label>
            <input className="input" required value={form.fullName} onChange={(e) => setForm({ ...form, fullName: e.target.value })} />
          </div>
          <div>
            <label className="label">Company</label>
            <input className="input" value={form.companyName} onChange={(e) => setForm({ ...form, companyName: e.target.value })} />
          </div>
        </div>

        <div className="grid grid-cols-2 gap-4">
          <div>
            <label className="label">Email *</label>
            <input className="input" type="email" required value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} />
          </div>
          <div>
            <label className="label">Phone</label>
            <input className="input" value={form.phone} onChange={(e) => setForm({ ...form, phone: e.target.value })} />
          </div>
        </div>

        <div>
          <label className="label">Primary domain *</label>
          <input
            className="input"
            required
            placeholder="clientbusiness.com"
            value={form.primaryDomain}
            onChange={(e) => setForm({ ...form, primaryDomain: e.target.value })}
          />
        </div>

        <div className="grid grid-cols-3 gap-4">
          <div className="col-span-2">
            <label className="label">Plan *</label>
            <input className="input" required value={form.subscriptionType} onChange={(e) => setForm({ ...form, subscriptionType: e.target.value })} />
          </div>
          <div>
            <label className="label">Seats</label>
            <input className="input" type="number" min={1} value={form.seatsPurchased} onChange={(e) => setForm({ ...form, seatsPurchased: Number(e.target.value) })} />
          </div>
        </div>

        <div className="grid grid-cols-2 gap-4">
          <div>
            <label className="label">Cost / seat (USD)</label>
            <input className="input" type="number" step="0.01" value={form.costPerSeat} onChange={(e) => setForm({ ...form, costPerSeat: Number(e.target.value) })} />
          </div>
          <div>
            <label className="label">Billing</label>
            <select className="input" value={form.billingCycle} onChange={(e) => setForm({ ...form, billingCycle: e.target.value as "yearly" | "monthly" })}>
              <option value="yearly">Yearly</option>
              <option value="monthly">Monthly</option>
            </select>
          </div>
        </div>

        <div className="flex justify-end gap-3 pt-4 border-t border-slate-200">
          <Link to="/clients" className="btn-secondary">Cancel</Link>
          <button type="submit" className="btn-primary" disabled={submit.isPending}>
            {submit.isPending ? "Provisioning..." : "Provision Client"}
          </button>
        </div>
      </form>
    </div>
  );
}
