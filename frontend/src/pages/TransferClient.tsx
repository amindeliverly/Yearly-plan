import { useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useNavigate } from "react-router-dom";
import { admins, clients, transfer } from "../api/endpoints";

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
    <div className="flex flex-col gap-lg max-w-2xl">
      <div>
        <h1 className="text-display font-display text-text-primary tracking-tight">
          Transfer Client to Own Admin
        </h1>
        <p className="text-body text-text-secondary mt-1">
          Move a client to their own dedicated admin pool with super-admin access.
        </p>
      </div>
      <div className="bg-bg-surface border border-border-base rounded-xl shadow-sm p-lg flex flex-col gap-md">
        {error && (
          <div className="bg-danger-bg border border-danger/20 text-status-failed-text text-body p-md rounded-lg">
            {error}
          </div>
        )}

        <div>
          <label className="label">Client</label>
          <input
            className="input mb-2"
            placeholder="Search clients..."
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
          <select
            className="input"
            value={clientId}
            onChange={(e) => setClientId(e.target.value)}
          >
            <option value="">— select —</option>
            {clientList.data?.items.map((c) => (
              <option key={c.id} value={c.id}>
                {c.fullName} ({c.primaryDomain})
              </option>
            ))}
          </select>
        </div>

        <div>
          <label className="label">Target admin pool (will receive the client)</label>
          <select
            className="input"
            value={targetAdminId}
            onChange={(e) => setTargetAdminId(e.target.value)}
          >
            <option value="">— select —</option>
            {adminList.data?.items.map((a) => (
              <option key={a.id} value={a.id}>
                {a.display_name} — {a.domain}
              </option>
            ))}
          </select>
        </div>

        <div className="bg-warning-bg border border-warning/20 text-status-warning-text text-body p-md rounded-lg flex gap-sm">
          <span className="material-symbols-outlined text-[18px] flex-shrink-0">warning</span>
          <span>
            The client's user will be created on the target admin and granted super admin access.
            Only after that succeeds will the original user, license, and domain be removed from the source admin.
          </span>
        </div>

        <div className="flex justify-end pt-sm">
          <button
            className="btn-primary"
            onClick={() => submit.mutate({ clientId, targetAdminId })}
            disabled={!clientId || !targetAdminId || submit.isPending}
          >
            <span className={`material-symbols-outlined text-[18px] ${submit.isPending ? "spinner" : ""}`}>
              swap_horiz
            </span>
            {submit.isPending ? "Initiating..." : "Initiate Transfer"}
          </button>
        </div>
      </div>
    </div>
  );
}
