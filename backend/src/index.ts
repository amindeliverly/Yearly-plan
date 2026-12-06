import { createApp } from "./app.js";
import { config } from "./lib/config.js";
import { logger } from "./lib/logger.js";
import { prisma } from "./lib/database.js";
import { redis } from "./lib/redis.js";
import { importSettingsCloudflareAccount } from "./lib/dns/index.js";

async function main() {
  const app = createApp();

  const server = app.listen(config.PORT, () => {
    logger.info(
      { port: config.PORT, env: config.NODE_ENV },
      "API server listening",
    );
  });

  // The Cloudflare key saved in Settings becomes the first DNS account (once; no network
  // call). Not fatal: until it runs, the key is still used from Settings.
  importSettingsCloudflareAccount().catch((err) =>
    logger.warn({ err: (err as Error)?.message ?? String(err) }, "importing the Settings Cloudflare key as a DNS account failed"),
  );

  const shutdown = async (signal: string) => {
    logger.info({ signal }, "shutting down");
    server.close();
    await prisma.$disconnect();
    await redis.quit().catch(() => {});
    process.exit(0);
  };

  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
}

main().catch((err) => {
  logger.fatal({ err }, "fatal error during startup");
  process.exit(1);
});
