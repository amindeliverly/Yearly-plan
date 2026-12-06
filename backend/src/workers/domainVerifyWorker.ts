import cron from "node-cron";
import { logger } from "../lib/logger.js";
import { sweepPendingVerifications } from "../modules/orders/domainAutoVerify.service.js";

// Every 3 minutes — advance any order domains still awaiting Google Directory
// verification. Fully headless: adds the TXT through a DNS account, runs siteVerification,
// polls the Directory verified flag (can lag minutes → ~3h), and provisions
// users once verified. It also finishes recycled pools' hand-overs (waiting for the
// client's admin, or our operator left behind) and resumes verified domains whose
// users still wait, and finishes cancels that emptied a recycled pool but stopped before
// securing our admin. (Recycles and hand-backs on cancel are handled separately by the
// migration worker.)
const CRON = process.env.DOMAIN_VERIFY_CRON ?? "*/3 * * * *";

let running = false;
cron.schedule(CRON, async () => {
  if (running) return; // never overlap sweeps
  running = true;
  try {
    const r = await sweepPendingVerifications();
    if (r.checked > 0 || r.resumed > 0 || r.handedOver > 0 || r.operatorsRemoved > 0 || r.cancelsFinished > 0) {
      logger.info({ ...r }, "domain-verify sweep complete");
    }
  } catch (err) {
    logger.error({ err }, "domain-verify sweep failed");
  } finally {
    running = false;
  }
});

logger.info({ cron: CRON }, "domain-verify worker started");

const shutdown = () => {
  logger.info("domain-verify worker shutting down");
  process.exit(0);
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
