import type { ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useParams } from "react-router-dom";
import { migrations } from "../api/endpoints";
import PageHeader from "../components/PageHeader";
import StatusDot, { DOT_CLASS, type DotTone } from "../components/StatusDot";
import { formatShortDateTime, formatTime, pluralEnUS } from "../lib/format";
import type { MigrationRunStatus, MigrationStepStatus, MigrationTask, MigrationTaskStatus } from "../api/types";

const RUN_TONE: Record<MigrationRunStatus, DotTone> = {
  running: "brand",
  completed: "success",
  partial: "warning",
  failed: "danger",
};

const TASK_TONE: Record<MigrationTaskStatus, DotTone> = {
  pending: "neutral",
  running: "brand",
  waiting: "warning",
  succeeded: "success",
  failed: "danger",
};

const STEP_TONE: Record<MigrationStepStatus, DotTone> = {
  done: "success",
  running: "brand",
  waiting: "warning",
  failed: "danger",
  pending: "neutral",
};

function humanize(value: string): string {
  const text = value.replace(/_/g, " ");
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** A status dot that takes the size of the text around it. */
function Dot({ tone, children }: { tone: DotTone; children: ReactNode }) {
  return (
    <span className="inline-flex items-center gap-1.5 align-top">
      <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${DOT_CLASS[tone]}`} aria-hidden />
      {children}
    </span>
  );
}

/** A cancel on a recycled pool the client holds (its first step brings our admin back). */
function isHandback(task: MigrationTask): boolean {
  return task.kind ? task.kind === "client_handback" : !!task.steps?.some((s) => s.key === "restore_operator");
}

function TaskCard({ task, onRetry, retrying }: { task: MigrationTask; onRetry: () => void; retrying: boolean }) {
  return (
    <section className="rounded-xl border border-border-base bg-bg-surface">
      <div className="flex items-start justify-between gap-4 px-5 pb-3 pt-4">
        <div className="min-w-0">
          {isHandback(task) ? (
            // nothing moves to the sub-domain: the client's domain is removed, our admin comes back there
            <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1 text-h3 text-text-primary">
              <span>
                Cancel <span className="font-mono">{task.clientDomain}</span>:
              </span>
              <span className="text-body text-text-secondary">
                {task.targetSubdomain ? (
                  <>
                    our admin back on <span className="font-mono">{task.targetSubdomain}</span>
                  </>
                ) : (
                  "our admin back on the pool's sub-domain"
                )}
              </span>
            </div>
          ) : (
            <div className="flex flex-wrap items-center gap-2 text-h3 text-text-primary">
              <span className="font-mono">{task.clientDomain}</span>
              <span className="material-symbols-outlined text-text-muted" aria-hidden>
                arrow_forward
              </span>
              {task.targetSubdomain ? (
                <span className="font-mono text-text-secondary">{task.targetSubdomain}</span>
              ) : (
                <span className="text-body text-text-muted">sub-domain not picked yet</span>
              )}
            </div>
          )}
          <div className="mt-0.5 text-caption text-text-muted">
            Pool <span className="font-mono">{task.adminAccount?.domain ?? task.adminAccountId.slice(0, 8)}</span>
            {" · "}admin <span className="font-mono">{task.adminAccount?.impersonationEmail ?? "—"}</span>
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-3">
          <StatusDot tone={TASK_TONE[task.status] ?? "neutral"}>{humanize(task.status)}</StatusDot>
          {task.status === "failed" && (
            <button className="btn-secondary" onClick={onRetry} disabled={retrying}>
              {retrying ? "Retrying…" : "Retry"}
            </button>
          )}
        </div>
      </div>

      {task.errorMessage && (
        <div className="mx-5 mb-3 rounded-lg border border-danger/20 bg-danger-bg px-3 py-2 text-[13px] text-status-failed-text">
          {task.errorMessage}
          {task.attempts > 0 && (
            <span className="tabular-nums text-text-muted"> · {pluralEnUS(task.attempts, "attempt", "attempts")}</span>
          )}
        </div>
      )}

      <ol className="flex flex-col gap-3 border-t border-border-base px-5 py-4">
        {task.steps?.map((s) => (
          <li key={s.key} className="flex items-baseline justify-between gap-4">
            <div className="min-w-0">
              <div className={`text-body ${s.status === "pending" ? "text-text-secondary" : "text-text-primary"}`}>
                <Dot tone={STEP_TONE[s.status] ?? "neutral"}>{s.label}</Dot>
              </div>
              {s.message && <div className="pl-3 text-caption text-text-muted">{s.message}</div>}
              {s.shots && s.shots.length > 0 && (
                <div className="pl-3 text-caption tabular-nums text-text-muted">
                  {pluralEnUS(s.shots.length, "screenshot", "screenshots")} saved
                </div>
              )}
            </div>
            <span className="shrink-0 text-caption tabular-nums text-text-muted">
              {humanize(s.status)}
              {s.at && ` · ${formatTime(s.at)}`}
            </span>
          </li>
        ))}
      </ol>
    </section>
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

  if (q.isLoading) return <div className="text-body text-text-muted">Loading migration…</div>;
  if (!q.data) return <div className="text-body text-text-muted">Migration not found</div>;

  const run = q.data;
  return (
    <div>
      <PageHeader
        back={{ to: "/migrations", label: "Migrations" }}
        title={run.label}
        subtitle={
          <span className="tabular-nums">
            <Dot tone={RUN_TONE[run.status] ?? "neutral"}>{humanize(run.status)}</Dot>
            {" · "}
            {run.projectName ? `Project ${run.projectName} · ` : ""}
            {pluralEnUS(run.tasks.length, "pool", "pools")} · started {formatShortDateTime(run.createdAt)}
          </span>
        }
      />

      <div className="flex flex-col gap-4">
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
