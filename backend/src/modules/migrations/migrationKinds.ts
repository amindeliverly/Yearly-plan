// ─────────────────────────────────────────────────────────────────────────────
// The kinds of migration task and their steps. A task stores its own step list
// (MigrationTask.steps), so its kind is read from the steps it was created with.
//
//   primary_swap     — first cancel of a pool whose client domain is the workspace
//                      primary: swap the primary onto the system sub-domain (browser),
//                      move our admin there, remove the client domain
//   client_handback  — cancel on a recycled pool a client holds: bring our admin back
//                      on the sub-domain (acting as the client's admin), then delete
//                      the client's users and remove the client domain
//
// Older versions of the system know only the primary-swap steps: their runner walks
// prepare, verify_swap, migrate_admin and remove_domain, finds each by key in the
// stored steps, runs the ones not done and makes up the ones it can't find. Run that
// way, a hand-back would rename the client's own admin onto our sub-domain and give
// the pool away (a rollback hazard). So a hand-back stores those four keys as done
// "guard" entries and names its own last step differently: an older runner then finds
// nothing to do and changes nothing in Google. The guards are never shown or run.
// ─────────────────────────────────────────────────────────────────────────────

export type MigrationTaskKind = "primary_swap" | "client_handback";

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
};

/** A stored step: a guard entry is marked `guard: true`. */
export interface GuardStep {
  key: string;
  label: string;
  status: "done";
  message: string;
  guard: true;
}

/**
 * The done entries a hand-back stores for an older version's runner (see the file
 * header). Their text is what staff see on the Migrations page of an older version.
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

/** The kind of a task from its stored steps (tasks made before kinds existed are primary swaps). */
export function taskKindOf(steps: unknown): MigrationTaskKind {
  if (Array.isArray(steps) && steps.some((s) => (s as { key?: unknown } | null)?.key === "restore_operator")) {
    return "client_handback";
  }
  return "primary_swap";
}
