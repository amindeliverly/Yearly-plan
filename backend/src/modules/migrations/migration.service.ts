import { prisma } from "../../lib/database.js";
import { ConflictError, NotFoundError } from "../../lib/errors.js";
import { logger } from "../../lib/logger.js";
import { getMigrationConcurrency } from "../settings/settings.service.js";
import {
  resolveSystemSubdomain,
  isDomainPrimary,
  isDomainPrimaryStrict,
  ensureSubdomainAddedAndTxt,
  migrateOperatorAdmin,
} from "../admins/adminRotation.service.js";
import { bringOperatorForRecycle, restoreOperator } from "../admins/poolHandover.service.js";
import { operatorOnSubdomain, runsAsClientAdmin } from "../admins/poolOperator.js";
import {
  clearClientForRecycle,
  makeSubdomainPrimary,
  readRecycleScope,
  recyclePrepare,
  removeClientDomainsForRecycle,
} from "../admins/poolRecycle.service.js";
import { demoteCancelledClientAdmins, noteRestoredPasswordTrusted } from "../admins/poolSecure.service.js";
import { finalizeClientDomainRemoval, removeDomainUsersForCancel } from "../orders/orderCancellation.service.js";
import {
  GUARDED_KINDS,
  OLDER_VERSION_GUARD,
  TASK_STEPS,
  USERS_SETTLING_MAX_MS,
  isGuardStep,
  taskKindOf,
  visibleSteps,
  type MigrationTaskKind,
} from "./migrationKinds.js";

// ─────────────────────────────────────────────────────────────────────────────
// Migration runner — the async, retryable work behind a cancel, with per-step
// observability. Three kinds of task (migrationKinds.ts):
//   pool_recycle     recycles a client's own workspace into a pool of ours: our
//                    sub-domain made primary (browser automation), a fresh admin of
//                    ours created on it, then every user and domain of the client
//                    removed (poolRecycle.service.ts)
//   client_handback  brings our admin back on a recycled pool the client holds,
//                    then removes the client's users and domain
//   primary_swap     the earlier recycle of a PRIMARY domain, which renamed the stored
//                    admin onto the sub-domain; none is created any more, stored ones
//                    still run
//
// Each MigrationTask is a resumable state machine over its own stored steps. The DB
// row IS the queue: a claim-based sweep runs up to `migration_concurrency` tasks at
// once (tunable live from the dashboard). Steps that need to wait (sub-domain not yet
// verified, primary swap still propagating, a new admin Google is still setting up)
// return "waiting" and are retried; only genuine errors count against the attempt
// budget. A hand-back and a pool recycle also store done guard entries that keep older
// versions of the system from running them as a primary swap (migrationKinds.ts); they
// never run here.
// ─────────────────────────────────────────────────────────────────────────────

type StepStatus = "pending" | "running" | "done" | "failed" | "waiting";
export interface TaskStep {
  key: string;
  label: string;
  status: StepStatus;
  message?: string;
  at?: string;
  shots?: string[];
  /** what a step keeps between its runs (a hand-back: the account it created for our admin) */
  data?: Record<string, unknown>;
  /** a done entry only older versions read (migrationKinds.ts); never run or shown */
  guard?: true;
}

const MAX_ATTEMPTS = 6; // genuine-error retries before a task hard-fails
const RETRY_MS = 2 * 60 * 1000; // wait between retry sweeps
const STALE_RUNNING_MS = 15 * 60 * 1000; // a "running" task older than this is presumed crashed

/**
 * A new task's steps. A hand-back and a pool recycle also carry the done guard entries
 * for older versions: after its own steps for a hand-back, before them for a pool
 * recycle, whose first step shares the key "prepare" with them (migrationKinds.ts).
 */
function initialSteps(kind: MigrationTaskKind = "primary_swap"): TaskStep[] {
  const steps: TaskStep[] = TASK_STEPS[kind].map((d) => ({ key: d.key, label: d.label, status: "pending" }));
  const guards = OLDER_VERSION_GUARD.map((g) => ({ ...g }));
  if (kind === "client_handback") return [...steps, ...guards];
  if (kind === "pool_recycle") return [...guards, ...steps];
  return steps;
}

// ── run/task creation ────────────────────────────────────────────────────────

export async function createMigrationRun(input: {
  label: string;
  /** what the run's tasks do; a project-wide cancel can mix kinds and keeps the default */
  kind?: MigrationTaskKind;
  projectName?: string | null;
  actorId?: string;
  actorEmail?: string;
}) {
  return prisma.migrationRun.create({
    data: {
      label: input.label,
      ...(input.kind ? { kind: input.kind } : {}),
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
  /** a pool_recycle: every order domain it sets out to remove (orderDomainId included) */
  orderDomainIds?: string[];
  clientDomain: string;
  targetSubdomain?: string | null;
  kind?: MigrationTaskKind;
}) {
  const task = await prisma.migrationTask.create({
    data: {
      migrationRunId: input.migrationRunId,
      adminAccountId: input.adminAccountId,
      orderDomainId: input.orderDomainId ?? null,
      orderDomainIds: [...new Set(input.orderDomainIds ?? [])],
      clientDomain: input.clientDomain,
      targetSubdomain: input.targetSubdomain ?? null,
      steps: initialSteps(input.kind) as unknown as object,
    },
  });
  await prisma.migrationRun.update({
    where: { id: input.migrationRunId },
    data: { totalTasks: { increment: 1 }, status: "running" },
  });
  return task;
}

/**
 * A single-pool task wrapped in its own run, a primary swap unless `kind` says otherwise.
 * The system itself no longer creates primary swaps (a cancel recycles a client's own
 * workspace with a pool_recycle task); this is for tools and tests.
 */
export async function enqueueSoloMigration(input: {
  adminAccountId: string;
  orderDomainId?: string | null;
  clientDomain: string;
  label?: string;
  actorId?: string;
  actorEmail?: string;
  kind?: MigrationTaskKind;
  targetSubdomain?: string | null;
}) {
  const run = await createMigrationRun({
    label: input.label ?? `Recycle ${input.clientDomain}`,
    ...(input.kind ? { kind: input.kind } : {}),
    actorId: input.actorId,
    actorEmail: input.actorEmail,
  });
  return enqueueMigrationTask({
    migrationRunId: run.id,
    adminAccountId: input.adminAccountId,
    orderDomainId: input.orderDomainId,
    clientDomain: input.clientDomain,
    targetSubdomain: input.targetSubdomain,
    kind: input.kind,
  });
}

// ── step handlers ────────────────────────────────────────────────────────────

type StepResult = {
  status: "done" | "waiting" | "failed";
  message?: string;
  shots?: string[];
  data?: Record<string, unknown>;
};

interface StepContext {
  taskId: string;
  kind: MigrationTaskKind;
  adminAccountId: string;
  clientDomain: string;
  orderDomainId: string | null;
  sub: string;
  /** who started the run (for the audit of user deletions) */
  actor: { actorId?: string; actorEmail?: string };
  /** what this step kept from its earlier runs */
  stepData?: Record<string, unknown>;
}

/**
 * The client made its own domain the workspace primary while it held the pool: Google
 * won't remove a primary domain, and nothing but a person can change it back. Our admin
 * runs the pool by then and the client's super admins have lost their rights, so staff
 * do it signed in as our admin (`operator`). `demotion`: what remove_users did to them.
 */
function clientDomainIsPrimary(
  domain: string,
  sub: string,
  usersDeleted: boolean,
  operator: string,
  demotion?: { demoted: string[]; errors: string[] },
  seatFreed = false,
): string {
  const demoted =
    demotion && demotion.demoted.length > 0
      ? ` Meanwhile the client's super admins were made regular users (${demotion.demoted.join(", ")}), so they can't change our admin.`
      : "";
  const refused =
    demotion && demotion.errors.length > 0
      ? ` Google refused to take super admin rights from ${demotion.errors.join("; ")}; the system tries again.`
      : "";
  return (
    `${domain} is the workspace's primary domain: the client made it primary while it held the pool, so Google won't remove it. ` +
    `Sign in to this workspace's Google Admin console as our admin ${operator} and make ${sub} the primary domain again (Account > Domains > Manage domains), then press Retry on this task.` +
    (usersDeleted ? "" : nothingDeletedYet(seatFreed)) +
    demoted +
    refused
  ).slice(0, 1000);
}

/**
 * " Nothing was deleted yet." for a hand-back's message, unless bringing our admin back
 * deleted one user to free a seat for it (seatFreedThisHandback).
 */
function nothingDeletedYet(seatFreed: boolean): string {
  return seatFreed
    ? " Only the user deleted to free a seat for our admin (see the pool history) was deleted so far."
    : " Nothing was deleted yet.";
}

/** True when this hand-back deleted a user to free a seat for our admin: seat_freed since the pool's newest hand-over. */
async function seatFreedThisHandback(adminAccountId: string): Promise<boolean> {
  const start = await prisma.adminPoolEvent.findFirst({
    where: { adminAccountId, eventType: "operator_handed_over" },
    orderBy: { createdAt: "desc" },
    select: { createdAt: true },
  });
  const freed = await prisma.adminPoolEvent.findFirst({
    where: { adminAccountId, eventType: "seat_freed", ...(start ? { createdAt: { gt: start.createdAt } } : {}) },
    select: { id: true },
  });
  return freed !== null;
}

/**
 * One step. In a hand-back or a pool recycle, an error thrown inside a step is a failed
 * attempt (retried). A primary swap keeps its behaviour from before: the error fails the
 * task at once (executeTask's catch).
 */
async function runStep(key: string, ctx: StepContext): Promise<StepResult> {
  if (ctx.kind === "primary_swap") return runStepUnsafe(key, ctx);
  try {
    return await runStepUnsafe(key, ctx);
  } catch (e) {
    return { status: "failed", message: (e as Error)?.message ?? String(e), data: ctx.stepData };
  }
}

async function runStepUnsafe(key: string, ctx: StepContext): Promise<StepResult> {
  const admin = await prisma.adminAccount.findUnique({ where: { id: ctx.adminAccountId } });
  if (!admin) return { status: "failed", message: "admin not found" };

  // A pool recycle whose domains are all gone while the pool went on without it (made
  // available, a new client on it) has nothing left to do: none of its steps touches
  // the pool again (poolRecycle.service.ts, readRecycleScope).
  if (ctx.kind === "pool_recycle") {
    const scope = await readRecycleScope(ctx.taskId);
    if (scope?.movedOn) {
      return {
        status: "done",
        message: `Nothing left to do, nothing changed: every domain this recycle set out to remove is gone and ${scope.why}.`,
      };
    }
  }

  switch (key) {
    case "prepare": {
      // pool_recycle: done at once when our sub-domain is in the workspace and verified
      if (ctx.kind === "pool_recycle") return recyclePrepare(admin, ctx.sub);
      const r = await ensureSubdomainAddedAndTxt(admin, ctx.sub);
      if (r === "no_dns") {
        return { status: "failed", message: "No DNS account is set up (Settings → DNS accounts), so the verification TXT can't be published" };
      }
      if (r === "no_zone") {
        return {
          status: "failed",
          message: `The DNS zone for ${ctx.sub} is in none of our DNS accounts (Settings → DNS accounts), so the verification TXT can't be published`,
        };
      }
      return { status: "done", message: `${ctx.sub} added + verification TXT live` };
    }
    case "verify_swap": {
      return makeSubdomainPrimary(admin, ctx.sub);
    }
    case "make_primary": {
      // pool_recycle: signed in as the client's admin, whose password the pool keeps
      return makeSubdomainPrimary(admin, ctx.sub, { recycle: true });
    }
    case "bring_operator": {
      // pool_recycle: a fresh admin of ours on the sub-domain, acting as the client's admin
      return bringOperatorForRecycle(admin.id, {
        taskId: ctx.taskId,
        sub: ctx.sub,
        clientDomain: ctx.clientDomain,
        data: ctx.stepData,
      });
    }
    case "clear_client": {
      // pool_recycle: every account of the client goes, acting as our admin
      return clearClientForRecycle(admin.id, { taskId: ctx.taskId, sub: ctx.sub, actor: ctx.actor });
    }
    case "remove_client_domains": {
      // pool_recycle: every domain but our sub-domain; then our admin is secured and the
      // pool made available
      return removeClientDomainsForRecycle(admin.id, {
        taskId: ctx.taskId,
        sub: ctx.sub,
        actor: ctx.actor,
        stepData: ctx.stepData,
      });
    }
    case "migrate_admin": {
      try {
        const { newImp, moved } = await migrateOperatorAdmin(admin.id, ctx.sub);
        return { status: "done", message: moved ? `operator admin → ${newImp}` : "already on sub-domain" };
      } catch (e) {
        return { status: "failed", message: (e as Error).message };
      }
    }
    case "restore_operator": {
      // client_handback: our admin back on the sub-domain, acting as the client's admin
      return restoreOperator(admin.id, { taskId: ctx.taskId, clientDomain: ctx.clientDomain, data: ctx.stepData });
    }
    case "remove_users": {
      // client_handback: the client's users go only once our admin runs the pool again
      if (!ctx.orderDomainId) return { status: "done", message: "no order domain to clear" };
      // Before anything is deleted, and even when deleting has to wait for staff, the
      // cancelled client's super admins lose their rights (acting as our admin), so
      // none of them can change our admin meanwhile.
      let demotion = { demoted: [] as string[], errors: [] as string[], everyone: false };
      if (operatorOnSubdomain(admin)) {
        try {
          demotion = await demoteCancelledClientAdmins(admin, ctx.clientDomain);
        } catch (e) {
          const nothing = nothingDeletedYet(await seatFreedThisHandback(admin.id)).trim().replace(/\.$/, "");
          return {
            status: "failed",
            message: `Google could not be read through our admin ${admin.impersonationEmail} to take admin rights from the client's super admins (${(e as Error)?.message ?? String(e)}). ${nothing}; the system tries again.`.slice(0, 1000),
          };
        }
        // No other account kept super admin rights right after the switch gave our admin
        // its password: only the system knows it (used if Google later refuses our admin
        // changing its own password; poolSecure.service.ts).
        if (ctx.kind === "client_handback" && demotion.everyone && demotion.errors.length === 0) {
          await noteRestoredPasswordTrusted(admin);
        }
      }
      if (!runsAsClientAdmin(admin) && ctx.clientDomain && (await isDomainPrimaryStrict(admin, ctx.clientDomain))) {
        const seatFreed = ctx.kind === "client_handback" && (await seatFreedThisHandback(admin.id));
        return {
          status: "failed",
          message: clientDomainIsPrimary(ctx.clientDomain, ctx.sub, false, admin.impersonationEmail, demotion, seatFreed),
        };
      }
      const r = await removeDomainUsersForCancel(ctx.orderDomainId, ctx.actor);
      const counts = `${r.usersDeleted} user(s) deleted, ${r.otherUsersDeleted} not in our records`;
      if (r.errors.length > 0) {
        return { status: "failed", message: `${counts}; still left: ${r.errors.join("; ")}`.slice(0, 1000) };
      }
      return { status: "done", message: counts };
    }
    case "remove_domain":
    case "remove_client_domain": {
      // never finalize while a client's admin runs the pool: the pool would go idle
      // without an admin of ours
      if (runsAsClientAdmin(admin)) {
        return { status: "failed", message: `our admin does not run this pool yet (it runs through ${admin.impersonationEmail})` };
      }
      // never delete a domain the API still reports primary: after a primary swap it
      // is still propagating; on a hand-back the client made it primary (no swap runs)
      if (ctx.clientDomain && (await isDomainPrimary(admin, ctx.clientDomain))) {
        if (ctx.kind === "client_handback") {
          return { status: "failed", message: clientDomainIsPrimary(ctx.clientDomain, ctx.sub, true, admin.impersonationEmail) };
        }
        return { status: "waiting", message: "primary-swap still propagating" };
      }
      if (ctx.orderDomainId) {
        // a hand-back secures our admin before the pool goes back to available (under
        // the pool's lock); a primary swap keeps its behaviour from before
        const handback = ctx.kind === "client_handback";
        const removal = await finalizeClientDomainRemoval(ctx.orderDomainId, { secureOperator: handback, lockPool: handback, ...(handback ? { actor: ctx.actor } : {}) });
        if (!removal.removed && removal.usersSettling) {
          // Google still counts the users deleted moments ago: wait, without using an
          // attempt, for up to USERS_SETTLING_MAX_MS from the first such refusal.
          const seen = typeof ctx.stepData?.usersSettlingSince === "string" ? Date.parse(ctx.stepData.usersSettlingSince) : NaN;
          const since = Number.isFinite(seen) ? seen : Date.now();
          if (Date.now() - since < USERS_SETTLING_MAX_MS) {
            return {
              status: "waiting",
              message: `Google has not finished deleting the users of ${ctx.clientDomain ?? "the domain"} yet (this takes a few minutes after they are deleted), so it did not remove the domain; tried again shortly.`,
              data: { ...(ctx.stepData ?? {}), usersSettlingSince: new Date(since).toISOString() },
            };
          }
        }
        if (!removal.removed) return { status: "failed", message: removal.error ?? "domain removal failed" };
        if (removal.busy) {
          return { status: "waiting", message: "Domain removed; another job is changing who runs this pool right now, so making it available is tried again shortly" };
        }
        if (removal.notIdle) return { status: "failed", message: removal.notIdle.slice(0, 1000) };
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
  let kind: MigrationTaskKind | null = null;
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

    // A task runs its own stored steps, in order (a primary swap's, or a hand-back's).
    const stored = task.steps as unknown as TaskStep[] | null;
    const steps = Array.isArray(stored) && stored.length > 0 ? stored : initialSteps();
    kind = taskKindOf(steps);

    const run = await prisma.migrationRun.findUnique({
      where: { id: task.migrationRunId },
      select: { createdById: true, createdByEmail: true },
    });
    const actor = { actorId: run?.createdById ?? undefined, actorEmail: run?.createdByEmail ?? undefined };

    for (const step of steps) {
      if (step.status === "done" || isGuardStep(step)) continue;

      step.status = "running";
      await persist(taskId, steps, { currentStep: step.label });

      const res = await runStep(step.key, {
        taskId,
        kind,
        adminAccountId: task.adminAccountId,
        clientDomain: task.clientDomain,
        orderDomainId: task.orderDomainId,
        sub,
        actor,
        stepData: step.data,
      });

      step.message = res.message;
      step.at = new Date().toISOString();
      if (res.shots?.length) step.shots = res.shots;
      if (res.data !== undefined) step.data = res.data;
      else if ("data" in res) delete step.data;

      if (res.status === "waiting") {
        step.status = "waiting";
        await persist(taskId, steps, {
          status: "waiting",
          nextAttemptAt: new Date(Date.now() + RETRY_MS),
          currentStep: step.label,
          claimToken: null,
        });
        log.info({ step: step.key }, "task waiting");
        return "waiting";
      }

      if (res.status === "failed") {
        const attempts = task.attempts + 1;
        if (attempts >= MAX_ATTEMPTS) {
          step.status = "failed";
          await persist(taskId, steps, {
            status: "failed",
            attempts,
            errorMessage: `${step.key}: ${res.message ?? "failed"}`,
            finishedAt: new Date(),
            claimToken: null,
          });
          await recomputeRunStatus(task.migrationRunId);
          log.warn({ step: step.key, attempts, msg: res.message }, "task failed (attempts exhausted)");
          return "failed";
        }
        step.status = "waiting"; // re-run this step next sweep
        await persist(taskId, steps, {
          status: "waiting",
          attempts,
          nextAttemptAt: new Date(Date.now() + RETRY_MS),
          errorMessage: `${step.key}: ${res.message ?? "failed"}`,
          currentStep: step.label,
          claimToken: null,
        });
        log.warn({ step: step.key, attempts, msg: res.message }, "task step failed — will retry");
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
    const message = (e as Error)?.message ?? String(e);
    // A primary swap fails at once, as it always has. A hand-back or a pool recycle
    // (whose step errors are results, so this is e.g. a busy database) tries again
    // later, counting it against the attempt budget.
    if ((kind ?? (await storedKind(taskId))) === "primary_swap") {
      await failTask(taskId, message).catch(() => {});
      return "failed";
    }
    return retryLater(taskId, message).catch(() => "failed" as const);
  } finally {
    inFlight.delete(taskId);
  }
}

/** A task's kind read again from the database (null when it can't be read). */
async function storedKind(taskId: string): Promise<MigrationTaskKind | null> {
  try {
    const t = await prisma.migrationTask.findUnique({ where: { id: taskId }, select: { steps: true } });
    return t ? taskKindOf(t.steps) : null;
  } catch {
    return null;
  }
}

async function retryLater(taskId: string, message: string): Promise<"waiting" | "failed"> {
  const task = await prisma.migrationTask.findUnique({ where: { id: taskId }, select: { attempts: true } });
  const attempts = (task?.attempts ?? 0) + 1;
  if (attempts >= MAX_ATTEMPTS) {
    await prisma.migrationTask.update({
      where: { id: taskId },
      data: { status: "failed", attempts, errorMessage: message, finishedAt: new Date(), claimToken: null },
    });
    const t = await prisma.migrationTask.findUnique({ where: { id: taskId }, select: { migrationRunId: true } });
    if (t) await recomputeRunStatus(t.migrationRunId);
    return "failed";
  }
  await prisma.migrationTask.update({
    where: { id: taskId },
    data: {
      status: "waiting",
      attempts,
      errorMessage: message,
      nextAttemptAt: new Date(Date.now() + RETRY_MS),
      claimToken: null,
    },
  });
  return "waiting";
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
  const run = await prisma.migrationRun.findUnique({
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
  // staff see the steps a task runs, not the guard entries kept for older versions, and
  // what kind of task it is (a recycle of a client's own workspace, a cancel on a
  // client-held pool, or an earlier primary-domain recycle)
  return (
    run && {
      ...run,
      tasks: run.tasks.map((t) => ({ ...t, kind: taskKindOf(t.steps), steps: visibleSteps(t.steps) as unknown as typeof t.steps })),
    }
  );
}

/**
 * Hand-back and pool recycle tasks an older version of the system marked succeeded
 * without running them (it skips them: see migrationKinds.ts), after this version runs
 * again: failed, with a plain message, so staff press Retry and the task resumes where it
 * stopped. Touches nothing in Google. Run when the migration worker starts.
 */
export async function reviveHandbacksSkippedByOlderVersion(): Promise<string[]> {
  const candidates = await prisma.migrationTask.findMany({
    where: { status: "succeeded", steps: { array_contains: [{ guard: true }] } },
    select: { id: true, steps: true, migrationRunId: true },
  });
  const skipped = candidates.filter(
    (t) => GUARDED_KINDS.includes(taskKindOf(t.steps)) && visibleSteps<TaskStep>(t.steps).some((s) => s.status !== "done"),
  );
  for (const t of skipped) {
    await prisma.migrationTask.updateMany({
      where: { id: t.id, status: "succeeded" },
      data: {
        status: "failed",
        errorMessage:
          "An older version of the system was running and stopped this cancel before it finished (it changed nothing in Google). Press Retry to finish the cancel.",
        finishedAt: new Date(),
        nextAttemptAt: null,
        claimToken: null,
      },
    });
  }
  for (const runId of new Set(skipped.map((t) => t.migrationRunId))) await recomputeRunStatus(runId);
  if (skipped.length > 0) {
    logger.warn({ tasks: skipped.map((t) => t.id) }, "hand-back or recycle tasks an older version skipped are failed again; press Retry");
  }
  return skipped.map((t) => t.id);
}

/**
 * Requeue a task (e.g. a failed one) for another attempt. A pool recycle whose domains
 * are all gone while the pool went on without it (made available, a new client on it)
 * is refused: it has nothing left to do, and queued again it would hold the pool from
 * its new client (readRecycleScope).
 */
export async function retryMigrationTask(taskId: string) {
  const current = await prisma.migrationTask.findUnique({ where: { id: taskId }, select: { steps: true } });
  if (!current) throw new NotFoundError("Migration task");
  if (taskKindOf(current.steps) === "pool_recycle") {
    const scope = await readRecycleScope(taskId);
    if (scope?.movedOn) {
      throw new ConflictError(
        `Nothing to retry: every domain this recycle set out to remove is gone and ${scope.why}, so the pool went on without it. Running it again would change nothing.`,
      );
    }
  }
  const task = await prisma.migrationTask.update({
    where: { id: taskId },
    data: { status: "pending", nextAttemptAt: new Date(), attempts: 0, errorMessage: null, claimToken: null },
  });
  await recomputeRunStatus(task.migrationRunId);
  return task;
}
