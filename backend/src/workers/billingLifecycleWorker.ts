import cron from "node-cron";
import { logger } from "../lib/logger.js";
import {
  runDueDeletions,
  runDueSuspensions,
} from "../modules/billing/billing-lifecycle.service.js";

// Every 5 minutes — scan for orders whose lifecycle timers have expired.
// Suspensions run first, then deletions (so a freshly-suspended order doesn't
// get deleted in the same tick).
const CRON = process.env.BILLING_LIFECYCLE_CRON ?? "*/5 * * * *";

cron.schedule(CRON, async () => {
  try {
    const suspended = await runDueSuspensions();
    if (suspended.checked > 0) {
      logger.info(
        { ...suspended },
        "billing-lifecycle: suspension sweep complete",
      );
    }
    const deleted = await runDueDeletions();
    if (deleted.checked > 0) {
      logger.warn({ ...deleted }, "billing-lifecycle: deletion sweep complete");
    }
  } catch (err) {
    logger.error({ err }, "billing-lifecycle sweep failed");
  }
});

logger.info({ cron: CRON }, "billing-lifecycle worker started");

const shutdown = () => {
  logger.info("billing-lifecycle worker shutting down");
  process.exit(0);
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
