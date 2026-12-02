import { useQuery } from "@tanstack/react-query";
import { audit } from "../api/endpoints";
import type { AuditLog as AuditEntry } from "../api/types";
import PageHeader from "../components/PageHeader";
import StatusDot, { type DotTone } from "../components/StatusDot";
import { formatShortDateTime } from "../lib/format";

const SEVERITY_TONE: Record<AuditEntry["severity"], DotTone> = {
  info: "neutral",
  warning: "warning",
  error: "danger",
  critical: "danger",
};

const ACTOR_LABEL: Record<AuditEntry["actorType"], string> = {
  staff: "Staff",
  system: "System",
  api: "API",
};

function humanize(value: string): string {
  const text = value.replace(/_/g, " ");
  return text.charAt(0).toUpperCase() + text.slice(1);
}

const TH = "whitespace-nowrap px-4 py-2.5 font-medium";
const TD = "px-4 py-2.5";

export default function AuditLog() {
  const list = useQuery({
    queryKey: ["audit"],
    queryFn: () => audit.list({ limit: 200 }),
    refetchInterval: 10_000,
  });

  return (
    <div>
      <PageHeader title="Activity" subtitle="Recent system and staff actions across the console" />

      <div className="overflow-hidden rounded-xl border border-border-base bg-bg-surface">
        <div className="overflow-x-auto">
          <table className="dense-table w-full border-collapse text-left">
            <thead className="border-b border-border-base bg-bg-muted text-[12px] leading-4 text-text-secondary">
              <tr>
                <th className={TH}>Time</th>
                <th className={TH}>Event</th>
                <th className={TH}>Actor</th>
                <th className={TH}>Target</th>
                <th className={TH}>Severity</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border-base text-[13px] text-text-primary">
              {list.data?.items.map((e) => (
                <tr key={e.id} className="align-top transition-colors duration-150 ease-out hover:bg-bg-muted/60">
                  <td className={`${TD} whitespace-nowrap tabular-nums text-text-muted`}>
                    {formatShortDateTime(e.createdAt)}
                  </td>
                  <td className={`${TD} font-mono`}>{e.eventType}</td>
                  <td className={TD}>
                    {e.actorEmail ?? <span className="text-text-muted">{ACTOR_LABEL[e.actorType] ?? e.actorType}</span>}
                  </td>
                  <td className={`${TD} text-text-secondary`}>
                    {e.targetLabel ?? e.targetType ?? <span className="text-text-muted">—</span>}
                  </td>
                  <td className={`${TD} whitespace-nowrap`}>
                    <StatusDot
                      tone={SEVERITY_TONE[e.severity] ?? "neutral"}
                      className={`align-top ${
                        e.severity === "critical"
                          ? "font-medium text-status-failed-text"
                          : e.severity === "info"
                            ? "text-text-secondary"
                            : "text-text-primary"
                      }`}
                    >
                      {humanize(e.severity)}
                    </StatusDot>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {list.isLoading && (
          <div className="py-12 text-center text-body text-text-muted">Loading activity…</div>
        )}
        {!list.isLoading && (list.data?.items.length ?? 0) === 0 && (
          <div className="py-12 text-center text-body text-text-muted">No activity yet</div>
        )}
      </div>
    </div>
  );
}
