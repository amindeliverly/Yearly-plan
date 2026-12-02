import { useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { clients, provisioning } from "../api/endpoints";
import PageHeader from "../components/PageHeader";
import { DOT_CLASS } from "../components/StatusDot";
import { formatDateTime } from "../lib/format";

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
        <PageHeader
          title="Cancellation scheduled"
          subtitle="Nothing changes in Google until the undo window closes"
        />
        <section className="rounded-xl border border-border-base bg-bg-surface p-6">
          <h2 className="flex items-center gap-2 text-h3 text-text-primary">
            <span className={`h-2 w-2 shrink-0 rounded-full ${DOT_CLASS.warning}`} aria-hidden />
            Pending cancellation
          </h2>
          <p className="mt-3 text-body text-text-secondary">
            The Google Workspace user and domain will be removed at
          </p>
          <p className="mt-1 text-h3 tabular-nums text-text-primary">
            {formatDateTime(scheduled.scheduledFor)}
          </p>
          <p className="mt-4 text-caption text-text-muted">
            Job <span className="font-mono">{scheduled.jobId}</span>
          </p>
          <div className="mt-5 flex gap-3">
            <button
              onClick={() => cancel.mutate(scheduled.jobId)}
              className="btn-secondary"
              disabled={cancel.isPending}
            >
              {cancel.isPending ? "Undoing…" : "Undo cancellation"}
            </button>
          </div>
        </section>
      </div>
    );
  }

  return (
    <div className="max-w-2xl">
      <PageHeader
        title="Cancel client"
        subtitle="Look up the client's domain in the admin pools, then schedule the cancellation"
      />

      <div className="flex flex-col gap-6">
        <section className="rounded-xl border border-border-base bg-bg-surface p-6">
          <label className="label" htmlFor="cancel-domain">
            Client domain
          </label>
          <div className="flex gap-3">
            <input
              id="cancel-domain"
              className="input flex-1"
              value={domain}
              onChange={(e) => setDomain(e.target.value)}
              placeholder="clientbusiness.com"
            />
            <button
              className={looked ? "btn-secondary" : "btn-primary"}
              onClick={() => lookup.mutate(domain)}
              disabled={!domain || lookup.isPending}
            >
              {lookup.isPending && (
                <span className="material-symbols-outlined spinner" aria-hidden>
                  progress_activity
                </span>
              )}
              Look up
            </button>
          </div>
          {error && (
            <div className="mt-3 rounded-lg border border-danger/20 bg-danger-bg px-3 py-2.5 text-body text-status-failed-text">
              {error}
            </div>
          )}
        </section>

        {looked && (
          <section className="rounded-xl border border-border-base bg-bg-surface p-6">
            <h2 className="mb-4 text-h3 text-text-primary">Confirm cancellation</h2>
            <dl className="flex flex-col gap-2.5">
              <Row k="Client" v={looked.client.fullName} />
              <Row k="Email" v={looked.client.email} mono />
              <Row k="Domain" v={looked.domain} mono />
              <Row
                k="Admin pool"
                v={`${looked.adminAccount.displayName} · ${looked.adminAccount.domain}`}
              />
              <Row
                k="Provisioned"
                v={looked.client.provisionedAt ? formatDateTime(looked.client.provisionedAt) : "—"}
              />
            </dl>
            <p className="mt-5 border-t border-border-base pt-4 text-[13px] text-text-secondary">
              The Google user is deleted, the license freed and the domain removed from the admin
              pool. You have 15 minutes to undo before the change reaches Google.
            </p>
            <div className="mt-5 flex gap-3">
              <button
                className="btn-danger-solid"
                onClick={() => submit.mutate({ domain: looked.domain })}
                disabled={submit.isPending}
              >
                {submit.isPending && (
                  <span className="material-symbols-outlined spinner" aria-hidden>
                    progress_activity
                  </span>
                )}
                {submit.isPending ? "Scheduling…" : "Schedule cancellation"}
              </button>
            </div>
          </section>
        )}
      </div>
    </div>
  );
}

function Row({ k, v, mono }: { k: string; v: string; mono?: boolean }) {
  return (
    <div className="flex gap-4">
      <dt className="w-32 shrink-0 text-[13px] leading-5 text-text-secondary">{k}</dt>
      <dd className={`min-w-0 break-words text-body text-text-primary ${mono ? "font-mono" : ""}`}>{v}</dd>
    </div>
  );
}
