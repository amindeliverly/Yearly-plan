import cron from "node-cron";
import { logger } from "../lib/logger.js";
import { sweepPendingVerifications } from "../modules/orders/domainAutoVerify.service.js";

// Every 3 minutes — advance any order domains still awaiting Google Directory
// verification. Fully headless: adds the Cloudflare TXT, runs siteVerification,
// polls the Directory verified flag (can lag minutes → ~3h), and provisions
// users once verified. (Primary-domain recycles on cancel are handled separately
// by the migration worker.)
const CRON = process.env.DOMAIN_VERIFY_CRON ?? "*/3 * * * *";

let running = false;
cron.schedule(CRON, async () => {
  if (running) return; // never overlap sweeps
  running = true;
  try {
    const r = await sweepPendingVerifications();
    if (r.checked > 0) {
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
