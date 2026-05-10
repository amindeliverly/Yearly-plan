import { useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { clients, provisioning } from "../api/endpoints";

interface Looked {
  client: { id: string; fullName: string; email: string; primaryDomain: string; provisionedAt: string };
  adminAccount: { id: string; displayName: string; domain: string };
  domain: string;
}

export default function CancelClient() {
  const [domain, setDomain] = useState("");
  const [looked, setLooked] = useState<Looked | null>(null);
  const [scheduled, setScheduled] = useState<{ jobId: string; scheduledFor: string } | null>(null);
  const [error, setError] = useState<string | null>(null);

  const lookup = useMutation({
    mutationFn: (d: string) => clients.byDomain(d),
    onSuccess: (data) => {
      setLooked(data as Looked);
      setError(null);
    },
    onError: (err: { response?: { data?: { message?: string } }; message: string }) => {
      setError(err.response?.data?.message ?? err.message);
      setLooked(null);
    },
  });

  const submit = useMutation({
    mutationFn: provisioning.deprovision,
    onSuccess: (data) => {
      setScheduled({ jobId: data.jobId, scheduledFor: data.scheduledFor });
    },
  });

  const cancel = useMutation({
    mutationFn: (jobId: string) => provisioning.cancelJob(jobId),
    onSuccess: () => {
      setScheduled(null);
      setLooked(null);
      setDomain("");
    },
  });

  if (scheduled) {
    return (
      <div className="max-w-2xl">
        <h1 className="text-2xl font-semibold mb-6">Cancellation Scheduled</h1>
        <div className="card bg-amber-50 border-amber-200">
          <div className="font-semibold text-amber-900">Pending cancellation — undo window active</div>
          <p className="text-sm text-slate-700 mt-2">
            The Google Workspace user and domain will be removed at:
          </p>
          <p className="font-mono text-sm mt-1">{new Date(scheduled.scheduledFor).toLocaleString()}</p>
          <p className="text-xs text-slate-500 mt-3">Job ID: {scheduled.jobId}</p>
          <div className="flex gap-3 mt-4">
            <button onClick={() => cancel.mutate(scheduled.jobId)} className="btn-secondary" disabled={cancel.isPending}>
              {cancel.isPending ? "Undoing..." : "Undo Cancellation"}
            </button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="max-w-2xl">
      <h1 className="text-2xl font-semibold mb-6">Cancel Client</h1>
      <div className="card mb-6">
        <label className="label">Client domain</label>
        <div className="flex gap-3">
          <input
            className="input flex-1"
            value={domain}
            onChange={(e) => setDomain(e.target.value)}
            placeholder="clientbusiness.com"
          />
          <button
            className="btn-primary"
            onClick={() => lookup.mutate(domain)}
            disabled={!domain || lookup.isPending}
          >
            Look up
          </button>
        </div>
        {error && <div className="text-red-700 text-sm mt-3">{error}</div>}
      </div>

      {looked && (
        <div className="card bg-red-50 border-red-200">
          <h2 className="text-lg font-semibold text-red-900 mb-3">Confirm cancellation</h2>
          <dl className="text-sm space-y-2">
            <div className="flex">
              <dt className="w-32 text-slate-600">Client:</dt>
              <dd className="font-medium">{looked.client.fullName}</dd>
            </div>
            <div className="flex">
              <dt className="w-32 text-slate-600">Email:</dt>
              <dd>{looked.client.email}</dd>
            </div>
            <div className="flex">
              <dt className="w-32 text-slate-600">Domain:</dt>
              <dd>{looked.domain}</dd>
            </div>
            <div className="flex">
              <dt className="w-32 text-slate-600">Admin pool:</dt>
              <dd>{looked.adminAccount.displayName} ({looked.adminAccount.domain})</dd>
            </div>
            <div className="flex">
              <dt className="w-32 text-slate-600">Provisioned:</dt>
              <dd>{looked.client.provisionedAt && new Date(looked.client.provisionedAt).toLocaleString()}</dd>
            </div>
          </dl>
          <p className="text-xs text-slate-600 mt-4">
            The Google user will be deleted, the license freed, and the domain removed from the admin
            pool. You will have 15 minutes to undo this action before the change is committed to Google.
          </p>
          <div className="flex gap-3 mt-4">
            <button
              className="btn-danger"
              onClick={() => submit.mutate({ domain: looked.domain })}
              disabled={submit.isPending}
            >
              {submit.isPending ? "Scheduling..." : "Confirm Cancel"}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
