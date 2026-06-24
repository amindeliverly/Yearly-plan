import { useQuery } from "@tanstack/react-query";
import { audit } from "../api/endpoints";

const SEVERITY_BADGE: Record<string, string> = {
  info: "bg-bg-muted text-text-secondary border-border-base",
  warning: "bg-warning-bg text-status-warning-text border-warning/20",
  error: "bg-danger-bg text-status-failed-text border-danger/20",
  critical: "bg-danger-bg text-status-failed-text border-danger font-semibold",
};

export default function AuditLog() {
  const list = useQuery({
    queryKey: ["audit"],
    queryFn: () => audit.list({ limit: 200 }),
    refetchInterval: 10_000,
  });

  return (
    <div className="flex flex-col gap-lg">
      <div>
        <h1 className="text-display font-display text-text-primary tracking-tight">
          Activity Feed
        </h1>
        <p className="text-body text-text-secondary mt-1">
          Recent system and staff actions across the platform.
        </p>
      </div>

      <div className="bg-bg-surface border border-border-base rounded-xl shadow-sm overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse dense-table">
            <thead className="bg-bg-muted text-label text-text-secondary">
              <tr>
                <th className="px-md py-sm font-medium">Time</th>
                <th className="px-md py-sm font-medium">Event</th>
                <th className="px-md py-sm font-medium">Actor</th>
                <th className="px-md py-sm font-medium">Target</th>
                <th className="px-md py-sm font-medium">Severity</th>
              </tr>
            </thead>
            <tbody className="text-body text-text-primary divide-y divide-border-base">
              {list.data?.items.map((e) => (
                <tr key={e.id} className="hover:bg-bg-app transition-colors align-top">
                  <td className="px-md py-sm text-caption text-text-muted whitespace-nowrap">
                    {new Date(e.createdAt).toLocaleString()}
                  </td>
                  <td className="px-md py-sm font-mono text-caption">{e.eventType}</td>
                  <td className="px-md py-sm text-caption">
                    {e.actorEmail ?? <span className="text-text-muted">{e.actorType}</span>}
                  </td>
                  <td className="px-md py-sm text-caption">
                    {e.targetLabel ?? e.targetType ?? "—"}
                  </td>
                  <td className="px-md py-sm">
                    <span
                      className={`inline-flex items-center px-2 py-0.5 rounded text-caption border ${SEVERITY_BADGE[e.severity]}`}
                    >
                      {e.severity}
                    </span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {list.isLoading && (
          <div className="py-xl text-center text-text-muted">Loading...</div>
        )}
        {!list.isLoading && (list.data?.items.length ?? 0) === 0 && (
          <div className="py-xl text-center text-text-muted">No activity yet.</div>
        )}
      </div>
    </div>
  );
}
