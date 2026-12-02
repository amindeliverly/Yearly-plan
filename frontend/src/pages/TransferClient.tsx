import { useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useNavigate } from "react-router-dom";
import { admins, clients, transfer } from "../api/endpoints";
import PageHeader from "../components/PageHeader";

export default function TransferClient() {
  const navigate = useNavigate();
  const [search, setSearch] = useState("");
  const [clientId, setClientId] = useState("");
  const [targetAdminId, setTargetAdminId] = useState("");
  const [error, setError] = useState<string | null>(null);

  const clientList = useQuery({
    queryKey: ["clients", "transfer", { search }],
    queryFn: () => clients.list({ search, status: "active", limit: 50 }),
  });
  const adminList = useQuery({
    queryKey: ["admins", "transfer"],
    queryFn: () => admins.list({ status: "active", orderBy: "name", limit: 1000 }),
  });

  const submit = useMutation({
    mutationFn: transfer.transfer,
    onSuccess: (data) => navigate(`/jobs/${data.jobId}`),
    onError: (err: { response?: { data?: { message?: string } }; message: string }) => {
      setError(err.response?.data?.message ?? err.message);
    },
  });

  return (
    <div className="max-w-2xl">
      <PageHeader
        title="Transfer client"
        subtitle="Move a client into their own admin pool, with super admin access"
      />

      <section className="flex flex-col gap-5 rounded-xl border border-border-base bg-bg-surface p-6">
        {error && (
          <div className="rounded-lg border border-danger/20 bg-danger-bg px-3 py-2.5 text-body text-status-failed-text">{error}</div>
        )}

        <div>
          <label className="label" htmlFor="transfer-client-search">
            Client
            <span className="req" aria-hidden>*</span>
          </label>
          <div className="relative mb-2">
            <span className="material-symbols-outlined pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-text-muted">
              search
            </span>
            <input
              id="transfer-client-search"
              className="input pl-9"
              placeholder="Search active clients"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
          </div>
          <select
            className="input"
            aria-label="Client"
            value={clientId}
            onChange={(e) => setClientId(e.target.value)}
          >
            <option value="">Select a client</option>
            {clientList.data?.items.map((c) => (
              <option key={c.id} value={c.id}>
                {c.fullName} ({c.primaryDomain})
              </option>
            ))}
          </select>
        </div>

        <div>
          <label className="label" htmlFor="transfer-target">
            Target admin pool
            <span className="req" aria-hidden>*</span>
          </label>
          <select
            id="transfer-target"
            className="input"
            value={targetAdminId}
            onChange={(e) => setTargetAdminId(e.target.value)}
          >
            <option value="">Select the pool that receives the client</option>
            {adminList.data?.items.map((a) => (
              <option key={a.id} value={a.id}>
                {a.display_name} · {a.domain}
              </option>
            ))}
          </select>
        </div>

        <div className="flex gap-3 rounded-lg bg-bg-muted px-4 py-3 text-[13px] text-text-secondary">
          <span className="material-symbols-outlined shrink-0 text-text-muted">info</span>
          <p>
            The client's user is created on the target pool and made super admin. Only when that
            succeeds are the original user, license and domain removed from the source pool.
          </p>
        </div>

        <div className="flex justify-end border-t border-border-base pt-5">
          <button
            className="btn-primary"
            onClick={() => submit.mutate({ clientId, targetAdminId })}
            disabled={!clientId || !targetAdminId || submit.isPending}
          >
            {submit.isPending && (
              <span className="material-symbols-outlined spinner" aria-hidden>
                progress_activity
              </span>
            )}
            {submit.isPending ? "Starting transfer…" : "Start transfer"}
          </button>
        </div>
      </section>
    </div>
  );
}
