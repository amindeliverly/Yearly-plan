// ─────────────────────────────────────────────────────────────────────────────
// The kinds of migration task and their steps. A task stores its own step list
// (MigrationTask.steps), so its kind is read from the steps it was created with.
//
//   pool_recycle     — the cancel of a client's own workspace ("Client A", the client's
//                      domain is the workspace primary): add our sub-domain, make it the
//                      primary (browser), create a fresh admin of ours on it and switch
//                      to it, then delete every user of the client (its admin too) and
//                      remove the client's domains. The pool is ours from then on.
//   client_handback  — cancel on a recycled pool a client holds: bring our admin back
//                      on the sub-domain (acting as the client's admin), then delete
//                      the client's users and remove the client domain
//   primary_swap     — the earlier recycle of a primary domain, which RENAMED the
//                      stored admin onto the sub-domain. No new ones are created (a
//                      client's own workspace is recycled by pool_recycle); tasks
//                      already stored still run their own steps.
//
// Older versions of the system must never act on a kind they do not know:
//   - d43b921 and older know only the primary-swap steps: their runner walks prepare,
//     verify_swap, migrate_admin and remove_domain, finds each by key in the stored
//     steps (the first entry with that key), runs the ones not done and makes up the
//     ones it can't find. Run that way, a hand-back would rename the client's own admin
//     onto our sub-domain and give the pool away (a rollback hazard).
//   - 701e310 also knows client_handback: its runner runs every stored step that is not
//     done and not a guard, in order, by key, and fails a step whose key it does not know.
// So a hand-back and a pool recycle store those four primary-swap keys as done "guard"
// entries, and name their own steps differently: an older runner finds nothing to run
// (d43b921 marks the task succeeded without a Google call; this version fails it again
// when it runs, so staff press Retry). A pool recycle's first step is named "prepare" too
// (it adds our sub-domain and its DNS TXT, as the primary swap's "prepare" does): its
// guards come FIRST, so d43b921 finds the guard under that key, while 701e310 runs that
// harmless step and then fails on "make_primary", a key it does not know, before
// anything is renamed or deleted (after its 6 attempts the task shows as failed; once
// this version runs again, staff press Retry). The guards are never shown or run.
// ─────────────────────────────────────────────────────────────────────────────

export type MigrationTaskKind = "primary_swap" | "client_handback" | "pool_recycle";

export interface StepDef {
  key: string;
  label: string;
}

export const TASK_STEPS: Record<MigrationTaskKind, StepDef[]> = {
  primary_swap: [
    { key: "prepare", label: "Add sub-domain + DNS TXT" },
    { key: "verify_swap", label: "Verify + change primary (browser)" },
    { key: "migrate_admin", label: "Move operator admin onto sub-domain" },
    { key: "remove_domain", label: "Remove client domain + finalize cancel" },
  ],
  client_handback: [
    { key: "restore_operator", label: "Bring our admin back (acting as the client's admin)" },
    { key: "remove_users", label: "Delete the client's users" },
    { key: "remove_client_domain", label: "Remove client domain + finalize cancel" },
  ],
  pool_recycle: [
    { key: "prepare", label: "Add our sub-domain + DNS TXT" },
    { key: "make_primary", label: "Make our sub-domain primary (browser)" },
    { key: "bring_operator", label: "Create our admin on the sub-domain" },
    { key: "clear_client", label: "Delete the client's users (its admin too)" },
    { key: "remove_client_domains", label: "Remove the client's domains + make the pool available" },
  ],
};

/**
 * How long a domain removal waits for Google to stop counting the users deleted just
 * before it ("A user still exists in the domain to be deleted"), before the refusal
 * counts as a failed attempt.
 */
export const USERS_SETTLING_MAX_MS = 60 * 60 * 1000;

/** Kinds that store the guard entries (see the file header). */
export const GUARDED_KINDS: MigrationTaskKind[] = ["client_handback", "pool_recycle"];

/** A stored step: a guard entry is marked `guard: true`. */
export interface GuardStep {
  key: string;
  label: string;
  status: "done";
  message: string;
  guard: true;
}

/**
 * The done entries a hand-back or a pool recycle stores for an older version's runner
 * (see the file header). Their text is what staff see on the Migrations page of an
 * older version.
 */
export const OLDER_VERSION_GUARD: GuardStep[] = TASK_STEPS.primary_swap.map((d, i) => ({
  key: d.key,
  label: "Not part of this task (kept for older versions of the system)",
  status: "done",
  message:
    i === 0
      ? "This cancel was started by a newer version of the system. An older version leaves it alone and shows it as succeeded without having done anything. Once the newer version runs again, this task shows as failed: press Retry to finish the cancel."
      : "Not run.",
  guard: true,
}));

/** True for a guard entry (never run, never shown). */
export function isGuardStep(step: unknown): boolean {
  return (step as { guard?: unknown } | null)?.guard === true;
}

/** The steps a task really runs (and staff see): its stored steps without guard entries. */
export function visibleSteps<T>(steps: T[] | unknown): T[] {
  return Array.isArray(steps) ? (steps as T[]).filter((s) => !isGuardStep(s)) : [];
}

/** Step keys only a pool recycle has. */
const POOL_RECYCLE_KEYS = new Set(["make_primary", "bring_operator", "clear_client", "remove_client_domains"]);

/** The kind of a task from its stored steps (tasks made before kinds existed are primary swaps). */
export function taskKindOf(steps: unknown): MigrationTaskKind {
  const keys = Array.isArray(steps) ? steps.map((s) => (s as { key?: unknown } | null)?.key) : [];
  if (keys.includes("restore_operator")) return "client_handback";
  if (keys.some((k) => typeof k === "string" && POOL_RECYCLE_KEYS.has(k))) return "pool_recycle";
  return "primary_swap";
}
