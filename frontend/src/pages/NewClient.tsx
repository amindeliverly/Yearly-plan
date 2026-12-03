import { useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Link, useNavigate } from "react-router-dom";
import { admins, provisioning } from "../api/endpoints";
import PageHeader from "../components/PageHeader";
import SeatSlots, { ourAdminSeat } from "../components/SeatSlots";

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

  const freeSeats = bestAdmin ? (bestAdmin.free_licenses ?? bestAdmin.total_licenses) : 0;

  return (
    <div className="max-w-4xl">
      <PageHeader
        title="New client"
        subtitle="Provision a client into the active admin pool with the most free seats"
      />

      <div className="flex flex-col gap-6">
        {bestAdmin && (
          <div className="flex flex-wrap items-center justify-between gap-4 rounded-xl border border-border-base bg-bg-surface px-5 py-4">
            <div className="min-w-0">
              <div className="text-caption text-text-muted">Will be provisioned in</div>
              <div className="mt-1 text-body font-medium text-text-primary">
                {bestAdmin.display_name}{" "}
                <span className="font-mono font-normal text-text-secondary">{bestAdmin.domain}</span>
              </div>
            </div>
            <div className="flex items-center gap-3">
              <SeatSlots
                used={bestAdmin.free_licenses == null ? null : bestAdmin.total_licenses - bestAdmin.free_licenses}
                total={bestAdmin.total_licenses}
                ours={ourAdminSeat(
                  bestAdmin.free_licenses == null ? null : bestAdmin.total_licenses - bestAdmin.free_licenses,
                  bestAdmin.client_users ?? bestAdmin.workspace_user_count,
                  bestAdmin.poolType,
                )}
              />
              <span className="text-[13px] tabular-nums text-text-secondary">
                {freeSeats.toLocaleString("en-US")} free {freeSeats === 1 ? "seat" : "seats"}
              </span>
            </div>
          </div>
        )}

        <form onSubmit={onSubmit} className="flex flex-col gap-5 rounded-xl border border-border-base bg-bg-surface p-6">
          {error && (
            <div className="rounded-lg border border-danger/20 bg-danger-bg px-3 py-2.5 text-body text-status-failed-text">{error}</div>
          )}

          <div className="grid grid-cols-2 gap-4">
            <div>
              <label className="label">Full name<span className="req" aria-hidden>*</span></label>
              <input className="input" required value={form.fullName} onChange={(e) => setForm({ ...form, fullName: e.target.value })} />
            </div>
            <div>
              <label className="label">
                Company <span className="font-normal text-text-muted">optional</span>
              </label>
              <input className="input" value={form.companyName} onChange={(e) => setForm({ ...form, companyName: e.target.value })} />
            </div>
          </div>

          <div className="grid grid-cols-2 gap-4">
            <div>
              <label className="label">Email<span className="req" aria-hidden>*</span></label>
              <input className="input" type="email" required value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} />
            </div>
            <div>
              <label className="label">
                Phone <span className="font-normal text-text-muted">optional</span>
              </label>
              <input className="input" value={form.phone} onChange={(e) => setForm({ ...form, phone: e.target.value })} />
            </div>
          </div>

          <div>
            <label className="label">Primary domain<span className="req" aria-hidden>*</span></label>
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
              <label className="label">Plan<span className="req" aria-hidden>*</span></label>
              <input className="input" required value={form.subscriptionType} onChange={(e) => setForm({ ...form, subscriptionType: e.target.value })} />
            </div>
            <div>
              <label className="label">Seats</label>
              <input className="input tabular-nums" type="number" min={1} value={form.seatsPurchased} onChange={(e) => setForm({ ...form, seatsPurchased: Number(e.target.value) })} />
            </div>
          </div>

          <div className="grid grid-cols-2 gap-4">
            <div>
              <label className="label">Cost per seat, USD</label>
              <input className="input tabular-nums" type="number" step="0.01" value={form.costPerSeat} onChange={(e) => setForm({ ...form, costPerSeat: Number(e.target.value) })} />
            </div>
            <div>
              <label className="label">Billing</label>
              <select className="input" value={form.billingCycle} onChange={(e) => setForm({ ...form, billingCycle: e.target.value as "yearly" | "monthly" })}>
                <option value="yearly">Yearly</option>
                <option value="monthly">Monthly</option>
              </select>
            </div>
          </div>

          <div className="flex justify-end gap-3 border-t border-border-base pt-5">
            <Link to="/clients" className="btn-secondary">Cancel</Link>
            <button type="submit" className="btn-primary" disabled={submit.isPending}>
              {submit.isPending ? "Provisioning…" : "Provision client"}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
