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
      <div className="flex flex-col gap-lg max-w-2xl">
        <h1 className="text-display font-display text-text-primary tracking-tight">
          Cancellation Scheduled
        </h1>
        <div className="bg-warning-bg border border-warning/20 rounded-xl shadow-sm p-lg">
          <div className="flex items-center gap-sm text-h3 font-h3 text-status-warning-text">
            <span className="material-symbols-outlined text-[20px]">schedule</span>
            Pending cancellation — undo window active
          </div>
          <p className="text-body text-text-secondary mt-sm">
            The Google Workspace user and domain will be removed at:
          </p>
          <p className="font-mono text-body text-text-primary mt-1">
            {new Date(scheduled.scheduledFor).toLocaleString()}
          </p>
          <p className="text-caption text-text-muted mt-md">Job ID: {scheduled.jobId}</p>
          <div className="flex gap-sm mt-md">
            <button
              onClick={() => cancel.mutate(scheduled.jobId)}
              className="btn-secondary"
              disabled={cancel.isPending}
            >
              <span className="material-symbols-outlined text-[18px]">undo</span>
              {cancel.isPending ? "Undoing..." : "Undo Cancellation"}
            </button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-lg max-w-2xl">
      <div>
        <h1 className="text-display font-display text-text-primary tracking-tight">Cancel Client</h1>
        <p className="text-body text-text-secondary mt-1">
          Look up a domain in your admin pools, then schedule its cancellation.
        </p>
      </div>

      <div className="bg-bg-surface border border-border-base rounded-xl shadow-sm p-lg">
        <label className="label">Client domain</label>
        <div className="flex gap-sm">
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
            <span className={`material-symbols-outlined text-[18px] ${lookup.isPending ? "spinner" : ""}`}>
              search
            </span>
            Look up
          </button>
        </div>
        {error && (
          <div className="bg-danger-bg border border-danger/20 text-status-failed-text text-body p-sm rounded-lg mt-sm">
            {error}
          </div>
        )}
      </div>

      {looked && (
        <div className="bg-danger-bg border border-danger/20 rounded-xl shadow-sm p-lg">
          <h2 className="text-h3 font-h3 text-status-failed-text mb-md flex items-center gap-sm">
            <span className="material-symbols-outlined text-[20px]">warning</span>
            Confirm cancellation
          </h2>
          <dl className="flex flex-col gap-sm">
            <Row k="Client" v={looked.client.fullName} />
            <Row k="Email" v={looked.client.email} />
            <Row k="Domain" v={looked.domain} mono />
            <Row
              k="Admin pool"
              v={`${looked.adminAccount.displayName} (${looked.adminAccount.domain})`}
            />
            <Row
              k="Provisioned"
              v={looked.client.provisionedAt ? new Date(looked.client.provisionedAt).toLocaleString() : "—"}
            />
          </dl>
          <p className="text-caption text-text-secondary mt-md">
            The Google user will be deleted, the license freed, and the domain removed from the admin
            pool. You will have 15 minutes to undo this action before the change is committed to Google.
          </p>
          <div className="flex gap-sm mt-md">
            <button
              className="btn-danger-solid"
              onClick={() => submit.mutate({ domain: looked.domain })}
              disabled={submit.isPending}
            >
              <span className={`material-symbols-outlined text-[18px] ${submit.isPending ? "spinner" : ""}`}>
                cancel
              </span>
              {submit.isPending ? "Scheduling..." : "Confirm Cancel"}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

function Row({ k, v, mono }: { k: string; v: string; mono?: boolean }) {
  return (
    <div className="flex">
      <dt className="w-32 text-caption text-text-muted uppercase tracking-wider">{k}</dt>
      <dd className={`text-body text-text-primary ${mono ? "font-mono" : ""}`}>{v}</dd>
    </div>
  );
}
