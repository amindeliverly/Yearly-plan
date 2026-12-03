import { useQuery } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { migrations } from "../api/endpoints";
import PageHeader from "../components/PageHeader";
import StatusDot, { type DotTone } from "../components/StatusDot";
import { formatShortDateTime } from "../lib/format";
import type { MigrationRunStatus } from "../api/types";

const RUN_TONE: Record<MigrationRunStatus, DotTone> = {
  running: "brand",
  completed: "success",
  partial: "warning",
  failed: "danger",
};

function humanize(value: string): string {
  const text = value.replace(/_/g, " ");
  return text.charAt(0).toUpperCase() + text.slice(1);
}

function TaskCounts({ counts }: { counts: Record<string, number> }) {
  const order: { key: string; tone: DotTone; label: string }[] = [
    { key: "succeeded", tone: "success", label: "done" },
    { key: "running", tone: "brand", label: "running" },
    { key: "waiting", tone: "warning", label: "waiting" },
    { key: "pending", tone: "neutral", label: "pending" },
    { key: "failed", tone: "danger", label: "failed" },
  ];
  return (
    <div className="flex flex-wrap gap-x-4 gap-y-1 tabular-nums text-text-secondary">
      {order
        .filter((o) => counts[o.key])
        .map((o) => (
          <StatusDot key={o.key} tone={o.tone}>
            {counts[o.key].toLocaleString("en-US")} {o.label}
          </StatusDot>
        ))}
    </div>
  );
}

const TH = "whitespace-nowrap px-4 py-2.5 font-medium";
const TD = "px-4 py-2.5";

export default function Migrations() {
  const q = useQuery({
    queryKey: ["migrations"],
    queryFn: () => migrations.list(),
    refetchInterval: 5000,
  });

  return (
    <div>
      <PageHeader
        title="Migrations"
        subtitle="Cancels that change a pool's admin side: a client's own workspace recycled onto our sub-domain, or our admin brought back to one of our pools a client holds. Open a run to follow each pool step by step."
      />

      <div className="overflow-hidden rounded-xl border border-border-base bg-bg-surface">
        <div className="overflow-x-auto">
          <table className="w-full border-collapse text-left">
            <thead className="border-b border-border-base bg-bg-muted text-[12px] leading-4 text-text-secondary">
              <tr>
                <th className={TH}>Run</th>
                <th className={TH}>Project</th>
                <th className={TH}>Status</th>
                <th className={TH}>Pools</th>
                <th className={TH}>Started</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border-base text-body text-text-primary">
              {q.data?.length === 0 && (
                <tr>
                  <td colSpan={5} className="px-4 py-12 text-center text-text-muted">
                    No migrations yet
                  </td>
                </tr>
              )}
              {q.data?.map((r) => (
                <tr key={r.id} className="transition-colors duration-150 ease-out hover:bg-bg-muted/60">
                  <td className={TD}>
                    <Link
                      to={`/migrations/${r.id}`}
                      className="font-medium text-text-primary transition-colors duration-150 ease-out hover:text-brand-primary"
                    >
                      {r.label}
                    </Link>
                  </td>
                  <td className={`${TD} text-[13px] text-text-secondary`}>
                    {r.projectName ?? <span className="text-text-muted">—</span>}
                  </td>
                  <td className={`${TD} whitespace-nowrap`}>
                    <StatusDot tone={RUN_TONE[r.status] ?? "neutral"}>{humanize(r.status)}</StatusDot>
                  </td>
                  <td className={TD}>
                    <TaskCounts counts={r.counts} />
                  </td>
                  <td className={`${TD} whitespace-nowrap text-[13px] tabular-nums text-text-muted`}>
                    {formatShortDateTime(r.createdAt)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
