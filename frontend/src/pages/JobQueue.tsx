import { useQuery } from "@tanstack/react-query";
import { Link, useParams } from "react-router-dom";
import { provisioning } from "../api/endpoints";

const STATUS_BADGE: Record<string, string> = {
  pending: "bg-bg-muted text-text-secondary border-border-base",
  scheduled: "bg-warning-bg text-status-warning-text border-warning/20",
  running: "bg-info-bg text-status-pending-text border-info/20",
  completed: "bg-success-bg text-status-active-text border-success/20",
  failed: "bg-danger-bg text-status-failed-text border-danger/20",
  rolled_back: "bg-warning-bg text-status-warning-text border-warning/20",
  cancelled: "bg-bg-muted text-text-muted border-border-base",
};

export default function JobQueue() {
  const list = useQuery({
    queryKey: ["jobs"],
    queryFn: () => provisioning.jobs({ limit: 100 }),
    refetchInterval: 5000,
  });

  return (
    <div className="flex flex-col gap-lg">
      <div>
        <h1 className="text-display font-display text-text-primary tracking-tight">Job Queue</h1>
        <p className="text-body text-text-secondary mt-1">
          Background provisioning and sync jobs across the platform.
        </p>
      </div>

      <div className="bg-bg-surface border border-border-base rounded-xl shadow-sm overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse dense-table">
            <thead className="bg-bg-muted text-label text-text-secondary">
              <tr>
                <th className="px-md py-sm font-medium">Type</th>
                <th className="px-md py-sm font-medium">Client / Target</th>
                <th className="px-md py-sm font-medium">Status</th>
                <th className="px-md py-sm font-medium">Created</th>
                <th className="px-md py-sm font-medium">Completed</th>
                <th className="px-md py-sm font-medium">Error</th>
              </tr>
            </thead>
            <tbody className="text-body text-text-primary divide-y divide-border-base">
              {list.data?.map((j) => (
                <tr key={j.id} className="hover:bg-bg-app transition-colors">
                  <td className="px-md py-sm">
                    <Link
                      to={`/jobs/${j.id}`}
                      className="font-medium text-brand-primary hover:text-brand-primary-hover hover:underline"
                    >
                      {j.jobType}
                    </Link>
                  </td>
                  <td className="px-md py-sm text-caption font-mono text-text-secondary">
                    {j.client?.primaryDomain ?? j.client?.fullName ?? "—"}
                  </td>
                  <td className="px-md py-sm">
                    <span
                      className={`inline-flex items-center px-2 py-0.5 rounded text-caption border ${STATUS_BADGE[j.status] ?? ""}`}
                    >
                      {j.status}
                    </span>
                  </td>
                  <td className="px-md py-sm text-caption text-text-muted whitespace-nowrap">
                    {new Date(j.createdAt).toLocaleString()}
                  </td>
                  <td className="px-md py-sm text-caption text-text-muted whitespace-nowrap">
                    {j.completedAt ? new Date(j.completedAt).toLocaleString() : "—"}
                  </td>
                  <td className="px-md py-sm text-caption text-status-failed-text truncate max-w-xs">
                    {j.errorMessage ?? ""}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {list.isLoading && (
          <div className="py-xl text-center text-text-muted">Loading...</div>
        )}
        {!list.isLoading && (list.data?.length ?? 0) === 0 && (
          <div className="py-xl text-center text-text-muted">No jobs yet.</div>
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

  if (job.isLoading) return <div className="text-text-muted">Loading...</div>;
  if (!job.data) return <div className="text-text-muted">Job not found</div>;

  return (
    <div className="flex flex-col gap-lg max-w-3xl">
      <Link
        to="/jobs"
        className="text-caption text-text-secondary hover:text-brand-primary inline-flex items-center gap-1 w-fit"
      >
        <span className="material-symbols-outlined text-[16px]">arrow_back</span>
        Back to job queue
      </Link>

      <div className="flex items-center gap-md">
        <h1 className="text-display font-display text-text-primary tracking-tight">
          {job.data.jobType}
        </h1>
        <span
          className={`inline-flex items-center px-3 py-1 rounded text-label border ${STATUS_BADGE[job.data.status]}`}
        >
          {job.data.status}
        </span>
      </div>

      <div className="bg-bg-surface border border-border-base rounded-xl shadow-sm p-lg flex flex-col gap-md">
        <div className="grid grid-cols-2 gap-md">
          <Field label="Created" value={new Date(job.data.createdAt).toLocaleString()} />
          {job.data.completedAt && (
            <Field label="Completed" value={new Date(job.data.completedAt).toLocaleString()} />
          )}
          {job.data.scheduledFor && (
            <Field label="Scheduled for" value={new Date(job.data.scheduledFor).toLocaleString()} />
          )}
        </div>

        {job.data.errorMessage && (
          <div className="bg-danger-bg border border-danger/20 text-status-failed-text text-body p-md rounded-lg">
            <div className="font-medium mb-1 flex items-center gap-1">
              <span className="material-symbols-outlined text-[16px]">error</span>
              Error
            </div>
            {job.data.errorMessage}
          </div>
        )}

        <div>
          <div className="text-caption text-text-muted uppercase tracking-wider mb-1">Payload</div>
          <pre className="bg-bg-app border border-border-base text-caption font-mono p-md rounded-lg overflow-auto max-h-64">
            {JSON.stringify(job.data.payload, null, 2)}
          </pre>
        </div>

        {job.data.result !== null && (
          <div>
            <div className="text-caption text-text-muted uppercase tracking-wider mb-1">Result</div>
            <pre className="bg-bg-app border border-border-base text-caption font-mono p-md rounded-lg overflow-auto max-h-64">
              {JSON.stringify(job.data.result, null, 2)}
            </pre>
          </div>
        )}
      </div>
    </div>
  );
}

function Field({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <div className="text-caption text-text-muted uppercase tracking-wider">{label}</div>
      <div className="text-body text-text-primary mt-0.5">{value}</div>
    </div>
  );
}
