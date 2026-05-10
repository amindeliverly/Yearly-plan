import { useQuery } from "@tanstack/react-query";
import { Link, useParams } from "react-router-dom";
import { provisioning } from "../api/endpoints";

const STATUS_BADGE: Record<string, string> = {
  pending: "bg-slate-100 text-slate-700",
  scheduled: "bg-amber-100 text-amber-800",
  running: "bg-blue-100 text-blue-700",
  completed: "bg-emerald-100 text-emerald-700",
  failed: "bg-red-100 text-red-700",
  rolled_back: "bg-orange-100 text-orange-800",
  cancelled: "bg-slate-100 text-slate-500",
};

export default function JobQueue() {
  const list = useQuery({
    queryKey: ["jobs"],
    queryFn: () => provisioning.jobs({ limit: 100 }),
    refetchInterval: 5000,
  });

  return (
    <div>
      <h1 className="text-2xl font-semibold mb-6">Job Queue</h1>
      <div className="card">
        <table className="w-full text-sm">
          <thead className="text-left text-slate-500 border-b border-slate-200">
            <tr>
              <th className="py-2">Type</th>
              <th>Client / Target</th>
              <th>Status</th>
              <th>Created</th>
              <th>Completed</th>
              <th>Error</th>
            </tr>
          </thead>
          <tbody>
            {list.data?.map((j) => (
              <tr key={j.id} className="border-b border-slate-100 hover:bg-slate-50">
                <td className="py-2 font-medium">
                  <Link to={`/jobs/${j.id}`} className="text-blue-600 hover:underline">
                    {j.jobType}
                  </Link>
                </td>
                <td className="text-xs">
                  {j.client?.primaryDomain ?? j.client?.fullName ?? "—"}
                </td>
                <td>
                  <span className={`badge ${STATUS_BADGE[j.status] ?? ""}`}>{j.status}</span>
                </td>
                <td className="text-xs text-slate-500">
                  {new Date(j.createdAt).toLocaleString()}
                </td>
                <td className="text-xs text-slate-500">
                  {j.completedAt && new Date(j.completedAt).toLocaleString()}
                </td>
                <td className="text-xs text-red-700 truncate max-w-xs">
                  {j.errorMessage ?? ""}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        {list.isLoading && <div className="py-8 text-center text-slate-500">Loading...</div>}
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

  if (job.isLoading) return <div>Loading...</div>;
  if (!job.data) return <div>Job not found</div>;

  return (
    <div className="max-w-3xl">
      <h1 className="text-2xl font-semibold mb-6">
        Job: <span className="text-slate-500">{job.data.jobType}</span>
      </h1>
      <div className="card space-y-3">
        <div>
          <span className={`badge ${STATUS_BADGE[job.data.status]}`}>{job.data.status}</span>
        </div>
        <div className="grid grid-cols-2 gap-3 text-sm">
          <div>
            <div className="text-slate-500">Created</div>
            <div>{new Date(job.data.createdAt).toLocaleString()}</div>
          </div>
          {job.data.completedAt && (
            <div>
              <div className="text-slate-500">Completed</div>
              <div>{new Date(job.data.completedAt).toLocaleString()}</div>
            </div>
          )}
          {job.data.scheduledFor && (
            <div>
              <div className="text-slate-500">Scheduled for</div>
              <div>{new Date(job.data.scheduledFor).toLocaleString()}</div>
            </div>
          )}
        </div>
        {job.data.errorMessage && (
          <div className="bg-red-50 text-red-700 text-sm p-3 rounded">
            <strong>Error:</strong> {job.data.errorMessage}
          </div>
        )}
        <div>
          <div className="text-slate-500 text-sm mb-1">Payload</div>
          <pre className="bg-slate-100 text-xs p-3 rounded overflow-auto max-h-64">
            {JSON.stringify(job.data.payload, null, 2)}
          </pre>
        </div>
        {job.data.result !== null && (
          <div>
            <div className="text-slate-500 text-sm mb-1">Result</div>
            <pre className="bg-slate-100 text-xs p-3 rounded overflow-auto max-h-64">
              {JSON.stringify(job.data.result, null, 2)}
            </pre>
          </div>
        )}
      </div>
    </div>
  );
}
