import type { ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link, useParams } from "react-router-dom";
import { provisioning } from "../api/endpoints";
import PageHeader from "../components/PageHeader";
import StatusDot, { DOT_CLASS, type DotTone } from "../components/StatusDot";
import { formatShortDateTime } from "../lib/format";

const STATUS_TONE: Record<string, DotTone> = {
  pending: "neutral",
  scheduled: "warning",
  running: "brand",
  completed: "success",
  failed: "danger",
  rolled_back: "warning",
  cancelled: "neutral",
};

function humanize(value: string): string {
  const text = value.replace(/_/g, " ");
  return text.charAt(0).toUpperCase() + text.slice(1);
}

const TH = "whitespace-nowrap px-4 py-2.5 font-medium";
const TD = "px-4 py-2.5";

export default function JobQueue() {
  const list = useQuery({
    queryKey: ["jobs"],
    queryFn: () => provisioning.jobs({ limit: 100 }),
    refetchInterval: 5000,
  });

  return (
    <div>
      <PageHeader
        title="Job queue"
        subtitle="Provisioning and sync jobs running in the background"
      />

      <div className="overflow-hidden rounded-xl border border-border-base bg-bg-surface">
        <div className="overflow-x-auto">
          <table className="dense-table w-full border-collapse text-left">
            <thead className="border-b border-border-base bg-bg-muted text-[12px] leading-4 text-text-secondary">
              <tr>
                <th className={TH}>Type</th>
                <th className={TH}>Client or target</th>
                <th className={TH}>Status</th>
                <th className={TH}>Created</th>
                <th className={TH}>Completed</th>
                <th className={TH}>Error</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border-base text-body text-text-primary">
              {list.data?.map((j) => (
                <tr key={j.id} className="transition-colors duration-150 ease-out hover:bg-bg-muted/60">
                  <td className={`${TD} whitespace-nowrap`}>
                    <Link
                      to={`/jobs/${j.id}`}
                      className="font-medium text-text-primary transition-colors duration-150 ease-out hover:text-brand-primary"
                    >
                      {humanize(j.jobType)}
                    </Link>
                  </td>
                  <td className={`${TD} whitespace-nowrap font-mono text-[13px] text-text-secondary`}>
                    {j.client?.primaryDomain ?? j.client?.fullName ?? <span className="text-text-muted">—</span>}
                  </td>
                  <td className={`${TD} whitespace-nowrap`}>
                    <StatusDot tone={STATUS_TONE[j.status] ?? "neutral"}>{humanize(j.status)}</StatusDot>
                  </td>
                  <td className={`${TD} whitespace-nowrap text-[13px] tabular-nums text-text-muted`}>
                    {formatShortDateTime(j.createdAt)}
                  </td>
                  <td className={`${TD} whitespace-nowrap text-[13px] tabular-nums text-text-muted`}>
                    {j.completedAt ? formatShortDateTime(j.completedAt) : "—"}
                  </td>
                  <td
                    className={`${TD} max-w-xs truncate text-[13px] text-status-failed-text`}
                    title={j.errorMessage ?? undefined}
                  >
                    {j.errorMessage ?? ""}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {list.isLoading && (
          <div className="py-12 text-center text-body text-text-muted">Loading jobs…</div>
        )}
        {!list.isLoading && (list.data?.length ?? 0) === 0 && (
          <div className="py-12 text-center text-body text-text-muted">No jobs yet</div>
        )}
      </div>
    </div>
  );
}

export function JobDetail() {
  const { id } = useParams<{ id: string }>();
  const job = useQuery({
    queryKey: ["job", id],
    queryFn: () => provisioning.job(id!),
    refetchInterval: (q) => {
      const status = (q.state.data as { status?: string } | undefined)?.status;
      return status && ["pending", "running", "scheduled"].includes(status) ? 2000 : false;
    },
  });

  if (job.isLoading) return <div className="text-body text-text-muted">Loading job…</div>;
  if (!job.data) return <div className="text-body text-text-muted">Job not found</div>;

  return (
    <div>
      <PageHeader
        back={{ to: "/jobs", label: "Job queue" }}
        title={humanize(job.data.jobType)}
        subtitle={
          <span className="inline-flex items-center gap-1.5 align-top">
            <span
              className={`h-1.5 w-1.5 shrink-0 rounded-full ${DOT_CLASS[STATUS_TONE[job.data.status] ?? "neutral"]}`}
              aria-hidden
            />
            {humanize(job.data.status)}
          </span>
        }
      />

      <section className="flex flex-col gap-6 rounded-xl border border-border-base bg-bg-surface p-6">
        <dl className="grid grid-cols-1 gap-x-8 gap-y-4 sm:grid-cols-3">
          <Field label="Created" value={formatShortDateTime(job.data.createdAt)} />
          {job.data.completedAt && (
            <Field label="Completed" value={formatShortDateTime(job.data.completedAt)} />
          )}
          {job.data.scheduledFor && (
            <Field label="Scheduled for" value={formatShortDateTime(job.data.scheduledFor)} />
          )}
        </dl>

        {job.data.errorMessage && (
          <div className="rounded-lg border border-danger/20 bg-danger-bg px-4 py-3 text-body text-status-failed-text">
            <div className="mb-1 font-medium">Error</div>
            {job.data.errorMessage}
          </div>
        )}

        <div>
          <div className="mb-1.5 text-label text-text-secondary">Payload</div>
          <pre className="max-h-64 overflow-auto rounded-lg border border-border-base bg-bg-muted p-4 font-mono text-caption text-text-primary">
            {JSON.stringify(job.data.payload, null, 2)}
          </pre>
        </div>

        {job.data.result !== null && (
          <div>
            <div className="mb-1.5 text-label text-text-secondary">Result</div>
            <pre className="max-h-64 overflow-auto rounded-lg border border-border-base bg-bg-muted p-4 font-mono text-caption text-text-primary">
              {JSON.stringify(job.data.result, null, 2)}
            </pre>
          </div>
        )}
      </section>
    </div>
  );
}

function Field({ label, value }: { label: string; value: ReactNode }) {
  return (
    <div>
      <dt className="text-caption text-text-muted">{label}</dt>
      <dd className="mt-1 text-body tabular-nums text-text-primary">{value}</dd>
    </div>
  );
}
