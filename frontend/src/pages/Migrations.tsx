import { useQuery } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { migrations } from "../api/endpoints";
import Chip, { type ChipTone } from "../components/Chip";
import type { MigrationRunStatus } from "../api/types";

const RUN_TONE: Record<MigrationRunStatus, ChipTone> = {
  running: "brand",
  completed: "success",
  partial: "warning",
  failed: "danger",
};

function CountPills({ counts }: { counts: Record<string, number> }) {
  const order: { key: string; tone: ChipTone; label: string }[] = [
    { key: "succeeded", tone: "success", label: "done" },
    { key: "running", tone: "brand", label: "running" },
    { key: "waiting", tone: "warning", label: "waiting" },
    { key: "pending", tone: "pending", label: "pending" },
    { key: "failed", tone: "danger", label: "failed" },
  ];
  return (
    <div className="flex flex-wrap gap-1">
      {order
        .filter((o) => counts[o.key])
        .map((o) => (
          <Chip key={o.key} tone={o.tone}>
            {counts[o.key]} {o.label}
          </Chip>
        ))}
    </div>
  );
}

export default function Migrations() {
  const q = useQuery({
    queryKey: ["migrations"],
    queryFn: () => migrations.list(),
    refetchInterval: 5000,
  });

  return (
    <div className="flex flex-col gap-lg">
      <div>
        <h1 className="text-display font-display text-text-primary tracking-tight">Migrations</h1>
        <p className="text-body text-text-secondary mt-1">
          Primary-domain recycles — each run groups the pools being migrated; open one to watch
          every pool's step-by-step progress and see exactly what succeeded or failed.
        </p>
      </div>

      <div className="bg-bg-surface border border-border-base rounded-xl shadow-sm overflow-hidden">
        <table className="w-full text-body">
          <thead>
            <tr className="text-left text-caption text-text-muted border-b border-border-base">
              <th className="px-md py-sm font-medium">Run</th>
              <th className="px-md py-sm font-medium">Project</th>
              <th className="px-md py-sm font-medium">Status</th>
              <th className="px-md py-sm font-medium">Tasks</th>
              <th className="px-md py-sm font-medium">Started</th>
            </tr>
          </thead>
          <tbody>
            {q.data?.length === 0 && (
              <tr>
                <td colSpan={5} className="px-md py-lg text-center text-text-muted">
                  No migrations yet.
                </td>
              </tr>
            )}
            {q.data?.map((r) => (
              <tr key={r.id} className="border-b border-border-base last:border-0 hover:bg-bg-muted/40">
                <td className="px-md py-sm">
                  <Link to={`/migrations/${r.id}`} className="text-brand-primary hover:underline font-medium">
                    {r.label}
                  </Link>
                </td>
                <td className="px-md py-sm text-text-secondary">{r.projectName ?? "—"}</td>
                <td className="px-md py-sm">
                  <Chip tone={RUN_TONE[r.status]}>{r.status}</Chip>
                </td>
                <td className="px-md py-sm">
                  <CountPills counts={r.counts} />
                </td>
                <td className="px-md py-sm text-caption text-text-muted">
                  {new Date(r.createdAt).toLocaleString()}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
