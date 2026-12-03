import cron from "node-cron";
import { logger } from "../lib/logger.js";
import { reviveHandbacksSkippedByOlderVersion, sweepMigrations } from "../modules/migrations/migration.service.js";

// Every 30 seconds — claim up to `migration_concurrency` (tunable live from the
// dashboard) migration tasks and run them in the background. Each task is a
// resumable state machine over its own steps: a primary-domain recycle (add
// sub-domain → verify + change primary via browser → move operator admin → remove
// client domain) or a client hand-back (bring our admin back → delete the client's
// users → remove the client domain, securing our admin before the pool is free).
// Tasks that are still verifying / propagating / waiting for Google simply get
// re-claimed on a later sweep.
const CRON = process.env.MIGRATION_SWEEP_CRON ?? "*/30 * * * * *";

let running = false;
cron.schedule(CRON, async () => {
  if (running) return; // the sweep itself never overlaps; fired tasks run independently
  running = true;
  try {
    const r = await sweepMigrations();
    if (r.claimed > 0) {
      logger.info({ ...r }, "migration sweep — tasks claimed");
    }
  } catch (err) {
    logger.error({ err }, "migration sweep failed");
  } finally {
    running = false;
  }
});

logger.info({ cron: CRON }, "migration worker started");

// After running an older version of the system (a rollback), hand-back tasks it marked
// succeeded without running them show as failed again, so staff can press Retry.
reviveHandbacksSkippedByOlderVersion().catch((err) =>
  logger.error({ err }, "could not check for hand-back tasks an older version skipped"),
);

const shutdown = () => {
  logger.info("migration worker shutting down");
  process.exit(0);
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
