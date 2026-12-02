import { prisma } from "../../lib/database.js";
import { logger } from "../../lib/logger.js";
import { getMigrationConcurrency } from "../settings/settings.service.js";
import {
  resolveSystemSubdomain,
  isDomainPrimary,
  ensureSubdomainAddedAndTxt,
  migrateOperatorAdmin,
} from "../admins/adminRotation.service.js";
import { verifyAndMakePrimaryForAdmin } from "../admins/primaryDomainAutomation.service.js";
import { finalizeClientDomainRemoval } from "../orders/orderCancellation.service.js";
import { pickProxyForAdmin } from "../proxies/proxy.service.js";

// ─────────────────────────────────────────────────────────────────────────────
// Migration runner — recycles a pool's PRIMARY domain onto its system sub-domain
// (browser automation), fully async + retryable, with per-step observability.
//
// Each MigrationTask is a resumable state machine over these steps. The DB row IS
// the queue: a claim-based sweep runs up to `migration_concurrency` tasks at once
// (tunable live from the dashboard). Steps that need to wait (sub-domain not yet
// verified, primary swap still propagating) return "waiting" and are retried; only
// genuine errors count against the attempt budget.
// ─────────────────────────────────────────────────────────────────────────────

type StepStatus = "pending" | "running" | "done" | "failed" | "waiting";
export interface TaskStep {
  key: string;
  label: string;
  status: StepStatus;
  message?: string;
  at?: string;
  shots?: string[];
}

const STEP_DEFS: { key: string; label: string }[] = [
  { key: "prepare", label: "Add sub-domain + DNS TXT" },
  { key: "verify_swap", label: "Verify + change primary (browser)" },
  { key: "migrate_admin", label: "Move operator admin onto sub-domain" },
  { key: "remove_domain", label: "Remove client domain + finalize cancel" },
];

const MAX_ATTEMPTS = 6; // genuine-error retries before a task hard-fails
const RETRY_MS = 2 * 60 * 1000; // wait between retry sweeps
const STALE_RUNNING_MS = 15 * 60 * 1000; // a "running" task older than this is presumed crashed

function initialSteps(): TaskStep[] {
  return STEP_DEFS.map((d) => ({ key: d.key, label: d.label, status: "pending" }));
}

// ── run/task creation ────────────────────────────────────────────────────────

export async function createMigrationRun(input: {
  label: string;
  projectName?: string | null;
  actorId?: string;
  actorEmail?: string;
}) {
  return prisma.migrationRun.create({
    data: {
      label: input.label,
      projectName: input.projectName ?? null,
      createdById: input.actorId ?? null,
      createdByEmail: input.actorEmail ?? null,
    },
  });
}

export async function enqueueMigrationTask(input: {
  migrationRunId: string;
  adminAccountId: string;
  orderDomainId?: string | null;
  clientDomain: string;
  targetSubdomain?: string | null;
}) {
  const task = await prisma.migrationTask.create({
    data: {
      migrationRunId: input.migrationRunId,
      adminAccountId: input.adminAccountId,
      orderDomainId: input.orderDomainId ?? null,
      clientDomain: input.clientDomain,
      targetSubdomain: input.targetSubdomain ?? null,
      steps: initialSteps() as unknown as object,
    },
  });
  await prisma.migrationRun.update({
    where: { id: input.migrationRunId },
    data: { totalTasks: { increment: 1 }, status: "running" },
  });
  return task;
}

/** Convenience: a single-pool migration wrapped in its own run. */
export async function enqueueSoloMigration(input: {
  adminAccountId: string;
  orderDomainId?: string | null;
  clientDomain: string;
  label?: string;
  actorId?: string;
  actorEmail?: string;
}) {
  const run = await createMigrationRun({
    label: input.label ?? `Recycle ${input.clientDomain}`,
    actorId: input.actorId,
    actorEmail: input.actorEmail,
  });
  return enqueueMigrationTask({
    migrationRunId: run.id,
    adminAccountId: input.adminAccountId,
    orderDomainId: input.orderDomainId,
    clientDomain: input.clientDomain,
  });
}

// ── step handlers ────────────────────────────────────────────────────────────

type StepResult = { status: "done" | "waiting" | "failed"; message?: string; shots?: string[] };

async function runStep(
  key: string,
  ctx: { taskId: string; adminAccountId: string; clientDomain: string; orderDomainId: string | null; sub: string },
): Promise<StepResult> {
  const admin = await prisma.adminAccount.findUnique({ where: { id: ctx.adminAccountId } });
  if (!admin) return { status: "failed", message: "admin not found" };

  switch (key) {
    case "prepare": {
      const r = await ensureSubdomainAddedAndTxt(admin, ctx.sub);
      if (r === "no_cloudflare") {
        return { status: "failed", message: "Cloudflare DNS not configured — cannot publish verification TXT" };
      }
      if (r === "no_zone") {
        return {
          status: "failed",
          message: `The DNS zone for ${ctx.sub} is not in the Cloudflare account saved in Settings — cannot publish verification TXT`,
        };
      }
      return { status: "done", message: `${ctx.sub} added + verification TXT live` };
    }
    case "verify_swap": {
      if (await isDomainPrimary(admin, ctx.sub)) return { status: "done", message: "already primary" };
      const proxy = await pickProxyForAdmin(ctx.adminAccountId);
      const res = await verifyAndMakePrimaryForAdmin(admin.id, ctx.sub, proxy);
      if (res.status === "swapped") return { status: "done", message: res.message, shots: res.shots };
      if (res.status === "waiting_verification")
        return { status: "waiting", message: res.message, shots: res.shots };
      // "blocked" | "error"
      return { status: "failed", message: res.message, shots: res.shots };
    }
    case "migrate_admin": {
      try {
        const { newImp, moved } = await migrateOperatorAdmin(admin.id, ctx.sub);
        return { status: "done", message: moved ? `operator admin → ${newImp}` : "already on sub-domain" };
      } catch (e) {
        return { status: "failed", message: (e as Error).message };
      }
    }
    case "remove_domain": {
      // never delete a domain the API still reports primary (swap still propagating)
      if (ctx.clientDomain && (await isDomainPrimary(admin, ctx.clientDomain))) {
        return { status: "waiting", message: "primary-swap still propagating" };
      }
      if (ctx.orderDomainId) {
        const removal = await finalizeClientDomainRemoval(ctx.orderDomainId);
        if (!removal.removed) return { status: "failed", message: removal.error ?? "domain removal failed" };
      }
      return { status: "done", message: "client domain removed; pool available" };
    }
    default:
      return { status: "failed", message: `unknown step ${key}` };
  }
}

// ── executor ─────────────────────────────────────────────────────────────────

const inFlight = new Set<string>();

type ExecOutcome = "running" | "waiting" | "succeeded" | "failed";

export async function executeTask(taskId: string): Promise<ExecOutcome> {
  if (inFlight.has(taskId)) return "running";
  inFlight.add(taskId);
  const log = logger.child({ svc: "migration.executeTask", taskId });
  try {
    const task = await prisma.migrationTask.findUnique({ where: { id: taskId } });
    if (!task || task.status === "succeeded" || task.status === "failed") return (task?.status as ExecOutcome) ?? "failed";

    const admin = await prisma.adminAccount.findUnique({ where: { id: task.adminAccountId } });
    if (!admin) {
      await failTask(taskId, "admin account not found");
      return "failed";
    }

    let sub = task.targetSubdomain;
    if (!sub) {
      sub = await resolveSystemSubdomain(admin);
      if (!sub) {
        await failTask(taskId, "no active System Domain configured — cannot pick a sub-domain");
        return "failed";
      }
      await prisma.migrationTask.update({ where: { id: taskId }, data: { targetSubdomain: sub } });
    }

    const steps = (task.steps as unknown as TaskStep[]) ?? initialSteps();

    for (const def of STEP_DEFS) {
      const step = steps.find((s) => s.key === def.key) ?? { key: def.key, label: def.label, status: "pending" as StepStatus };
      if (step.status === "done") continue;

      step.status = "running";
      await persist(taskId, steps, { currentStep: def.label });

      const res = await runStep(def.key, {
        taskId,
        adminAccountId: task.adminAccountId,
        clientDomain: task.clientDomain,
        orderDomainId: task.orderDomainId,
        sub,
      });

      step.message = res.message;
      step.at = new Date().toISOString();
      if (res.shots?.length) step.shots = res.shots;

      if (res.status === "waiting") {
        step.status = "waiting";
        await persist(taskId, steps, {
          status: "waiting",
          nextAttemptAt: new Date(Date.now() + RETRY_MS),
          currentStep: def.label,
          claimToken: null,
        });
        log.info({ step: def.key }, "task waiting");
        return "waiting";
      }

      if (res.status === "failed") {
        const attempts = task.attempts + 1;
        if (attempts >= MAX_ATTEMPTS) {
          step.status = "failed";
          await persist(taskId, steps, {
            status: "failed",
            attempts,
            errorMessage: `${def.key}: ${res.message ?? "failed"}`,
            finishedAt: new Date(),
            claimToken: null,
          });
          await recomputeRunStatus(task.migrationRunId);
          log.warn({ step: def.key, attempts, msg: res.message }, "task failed (attempts exhausted)");
          return "failed";
        }
        step.status = "waiting"; // re-run this step next sweep
        await persist(taskId, steps, {
          status: "waiting",
          attempts,
          nextAttemptAt: new Date(Date.now() + RETRY_MS),
          errorMessage: `${def.key}: ${res.message ?? "failed"}`,
          currentStep: def.label,
          claimToken: null,
        });
        log.warn({ step: def.key, attempts, msg: res.message }, "task step failed — will retry");
        return "waiting";
      }

      step.status = "done";
      await persist(taskId, steps, {});
    }

    await persist(taskId, steps, {
      status: "succeeded",
      currentStep: null,
      finishedAt: new Date(),
      errorMessage: null,
      claimToken: null,
    });
    await recomputeRunStatus(task.migrationRunId);
    log.info("task succeeded");
    return "succeeded";
  } catch (e) {
    log.error({ err: e }, "executeTask crashed");
    await failTask(taskId, (e as Error).message).catch(() => {});
    return "failed";
  } finally {
    inFlight.delete(taskId);
  }
}

async function persist(taskId: string, steps: TaskStep[], extra: Record<string, unknown>): Promise<void> {
  await prisma.migrationTask.update({
    where: { id: taskId },
    data: { steps: steps as unknown as object, ...extra },
  });
}

async function failTask(taskId: string, message: string): Promise<void> {
  const t = await prisma.migrationTask.update({
    where: { id: taskId },
    data: { status: "failed", errorMessage: message, finishedAt: new Date(), claimToken: null },
  });
  await recomputeRunStatus(t.migrationRunId);
}

async function recomputeRunStatus(runId: string): Promise<void> {
  const tasks = await prisma.migrationTask.findMany({
    where: { migrationRunId: runId },
    select: { status: true },
  });
  const any = (s: string) => tasks.some((t) => t.status === s);
  let status: "running" | "completed" | "partial" | "failed";
  if (any("pending") || any("running") || any("waiting")) status = "running";
  else if (any("succeeded") && any("failed")) status = "partial";
  else if (any("failed")) status = "failed";
  else status = "completed";
  await prisma.migrationRun.update({ where: { id: runId }, data: { status } });
}

// ── runner sweep (called by the worker on a short cron) ───────────────────────

export async function sweepMigrations(): Promise<{ claimed: number; running: number; concurrency: number }> {
  // reclaim tasks stuck "running" from a crashed/restarted worker
  await prisma.migrationTask.updateMany({
    where: { status: "running", startedAt: { lt: new Date(Date.now() - STALE_RUNNING_MS) } },
    data: { status: "waiting", claimToken: null },
  });

  const concurrency = await getMigrationConcurrency();
  const running = await prisma.migrationTask.count({ where: { status: "running" } });
  const slots = Math.max(0, concurrency - running);
  if (slots === 0) return { claimed: 0, running, concurrency };

  const candidates = await prisma.migrationTask.findMany({
    where: {
      status: { in: ["pending", "waiting"] },
      OR: [{ nextAttemptAt: null }, { nextAttemptAt: { lte: new Date() } }],
    },
    orderBy: { createdAt: "asc" },
    take: slots,
    select: { id: true },
  });

  let claimed = 0;
  for (const c of candidates) {
    // atomic claim: only if still claimable
    const upd = await prisma.migrationTask.updateMany({
      where: { id: c.id, status: { in: ["pending", "waiting"] } },
      data: { status: "running", startedAt: new Date() },
    });
    if (upd.count === 0) continue;
    claimed += 1;
    // fire-and-forget: the task runs in the background across sweeps
    void executeTask(c.id);
  }
  return { claimed, running: running + claimed, concurrency };
}

// ── read / control (dashboard) ───────────────────────────────────────────────

export async function listMigrationRuns(limit = 50) {
  return prisma.migrationRun.findMany({
    orderBy: { createdAt: "desc" },
    take: limit,
    include: { tasks: { select: { status: true } } },
  });
}

export async function getMigrationRun(id: string) {
  return prisma.migrationRun.findUnique({
    where: { id },
    include: {
      tasks: {
        orderBy: { createdAt: "asc" },
        include: {
          adminAccount: {
            select: { id: true, domain: true, displayName: true, impersonationEmail: true, projectName: true },
          },
        },
      },
    },
  });
}

/** Requeue a task (e.g. a failed one) for another attempt. */
export async function retryMigrationTask(taskId: string) {
  const task = await prisma.migrationTask.update({
    where: { id: taskId },
    data: { status: "pending", nextAttemptAt: new Date(), attempts: 0, errorMessage: null, claimToken: null },
  });
  await recomputeRunStatus(task.migrationRunId);
  return task;
}
