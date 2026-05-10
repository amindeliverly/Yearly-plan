import { useQuery } from "@tanstack/react-query";
import { audit } from "../api/endpoints";

const SEVERITY_BADGE: Record<string, string> = {
  info: "bg-slate-100 text-slate-700",
  warning: "bg-amber-100 text-amber-800",
  error: "bg-red-100 text-red-700",
  critical: "bg-red-200 text-red-900 font-semibold",
};

export default function AuditLog() {
  const list = useQuery({
    queryKey: ["audit"],
    queryFn: () => audit.list({ limit: 200 }),
    refetchInterval: 10_000,
  });

  return (
    <div>
      <h1 className="text-2xl font-semibold mb-6">Activity Feed</h1>
      <div className="card">
        <table className="w-full text-sm">
          <thead className="text-left text-slate-500 border-b border-slate-200">
            <tr>
              <th className="py-2">Time</th>
              <th>Event</th>
              <th>Actor</th>
              <th>Target</th>
              <th>Severity</th>
            </tr>
          </thead>
          <tbody>
            {list.data?.items.map((e) => (
              <tr key={e.id} className="border-b border-slate-100 hover:bg-slate-50 align-top">
                <td className="py-2 text-xs text-slate-500 whitespace-nowrap">
                  {new Date(e.createdAt).toLocaleString()}
                </td>
                <td className="font-mono text-xs">{e.eventType}</td>
                <td className="text-xs">
                  {e.actorEmail ?? <span className="text-slate-400">{e.actorType}</span>}
                </td>
                <td className="text-xs">
                  {e.targetLabel ?? e.targetType ?? "—"}
                </td>
                <td>
                  <span className={`badge ${SEVERITY_BADGE[e.severity]}`}>{e.severity}</span>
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
