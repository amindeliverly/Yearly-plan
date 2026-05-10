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
    <div className="max-w-2xl">
      <h1 className="text-2xl font-semibold mb-6">Transfer Client to Own Admin</h1>
      <div className="card space-y-4">
        {error && <div className="bg-red-50 text-red-700 text-sm p-3 rounded">{error}</div>}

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

        <div className="bg-amber-50 text-amber-900 text-sm p-3 rounded">
          The client's user will be created on the target admin and granted super admin access.
          Only after that succeeds will the original user, license, and domain be removed from the source admin.
        </div>

        <div className="flex justify-end pt-2">
          <button
            className="btn-primary"
            onClick={() => submit.mutate({ clientId, targetAdminId })}
            disabled={!clientId || !targetAdminId || submit.isPending}
          >
            {submit.isPending ? "Initiating..." : "Initiate Transfer"}
          </button>
        </div>
      </div>
    </div>
  );
}
