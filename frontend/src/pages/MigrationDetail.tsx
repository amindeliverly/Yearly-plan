import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useParams } from "react-router-dom";
import { migrations } from "../api/endpoints";
import Chip, { type ChipTone } from "../components/Chip";
import type { MigrationStepStatus, MigrationTask, MigrationTaskStatus } from "../api/types";

const TASK_TONE: Record<MigrationTaskStatus, ChipTone> = {
  pending: "pending",
  running: "brand",
  waiting: "warning",
  succeeded: "success",
  failed: "danger",
};

const STEP_ICON: Record<MigrationStepStatus, { icon: string; cls: string }> = {
  done: { icon: "check_circle", cls: "text-status-active-text" },
  running: { icon: "progress_activity", cls: "text-brand-primary animate-spin" },
  waiting: { icon: "schedule", cls: "text-status-warning-text" },
  failed: { icon: "error", cls: "text-status-failed-text" },
  pending: { icon: "radio_button_unchecked", cls: "text-text-muted" },
};

function TaskCard({ task, onRetry, retrying }: { task: MigrationTask; onRetry: () => void; retrying: boolean }) {
  return (
    <div className="bg-bg-surface border border-border-base rounded-xl shadow-sm p-md flex flex-col gap-sm">
      <div className="flex items-start justify-between gap-md">
        <div>
          <div className="text-h3 font-h3 text-text-primary flex items-center gap-2">
            <span className="font-mono">{task.clientDomain}</span>
            <span className="material-symbols-outlined text-[18px] text-text-muted">arrow_forward</span>
            <span className="font-mono text-text-secondary">{task.targetSubdomain ?? "…"}</span>
          </div>
          <div className="text-caption text-text-muted mt-0.5">
            pool {task.adminAccount?.domain ?? task.adminAccountId.slice(0, 8)} · admin{" "}
            {task.adminAccount?.impersonationEmail ?? "—"}
          </div>
        </div>
        <div className="flex items-center gap-2 shrink-0">
          <Chip tone={TASK_TONE[task.status]}>{task.status}</Chip>
          {task.status === "failed" && (
            <button className="btn-secondary text-caption" onClick={onRetry} disabled={retrying}>
              {retrying ? "Retrying…" : "Retry"}
            </button>
          )}
        </div>
      </div>

      {task.errorMessage && (
        <div className="text-caption text-status-failed-text bg-danger-bg border border-danger/20 rounded-lg px-sm py-1.5">
          {task.errorMessage}
          {task.attempts > 0 && <span className="text-text-muted"> · {task.attempts} attempt(s)</span>}
        </div>
      )}

      <ol className="flex flex-col gap-1.5 mt-1">
        {task.steps?.map((s) => {
          const m = STEP_ICON[s.status];
          return (
            <li key={s.key} className="flex items-start gap-2">
              <span className={`material-symbols-outlined text-[18px] mt-0.5 ${m.cls}`}>{m.icon}</span>
              <div className="flex-1">
                <div className="text-body text-text-primary">{s.label}</div>
                {s.message && <div className="text-caption text-text-muted">{s.message}</div>}
                {s.shots && s.shots.length > 0 && (
                  <div className="text-caption text-text-muted">📸 {s.shots.length} screenshot(s)</div>
                )}
              </div>
              {s.at && (
                <span className="text-caption text-text-muted shrink-0">
                  {new Date(s.at).toLocaleTimeString()}
                </span>
              )}
            </li>
          );
        })}
      </ol>
    </div>
  );
}

export default function MigrationDetail() {
  const { id } = useParams<{ id: string }>();
  const qc = useQueryClient();
  const q = useQuery({
    queryKey: ["migration", id],
    queryFn: () => migrations.get(id!),
    enabled: !!id,
    refetchInterval: 4000,
  });

  const retry = useMutation({
    mutationFn: (taskId: string) => migrations.retryTask(taskId),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["migration", id] }),
  });

  if (q.isLoading) return <div className="text-text-muted">Loading…</div>;
  if (!q.data) return <div className="text-text-muted">Migration not found.</div>;

  const run = q.data;
  return (
    <div className="flex flex-col gap-lg">
      <div>
        <Link to="/migrations" className="text-caption text-brand-primary hover:underline">
          ← All migrations
        </Link>
        <div className="flex items-center gap-3 mt-1">
          <h1 className="text-display font-display text-text-primary tracking-tight">{run.label}</h1>
          <Chip tone={run.status === "completed" ? "success" : run.status === "failed" ? "danger" : run.status === "partial" ? "warning" : "brand"}>
            {run.status}
          </Chip>
        </div>
        <p className="text-body text-text-secondary mt-1">
          {run.projectName ? `Project: ${run.projectName} · ` : ""}
          {run.tasks.length} pool(s) · started {new Date(run.createdAt).toLocaleString()}
        </p>
      </div>

      <div className="flex flex-col gap-md">
        {run.tasks.map((t) => (
          <TaskCard
            key={t.id}
            task={t}
            onRetry={() => retry.mutate(t.id)}
            retrying={retry.isPending && retry.variables === t.id}
          />
        ))}
      </div>
    </div>
  );
}
