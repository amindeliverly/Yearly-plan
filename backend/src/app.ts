import express, { type ErrorRequestHandler, type RequestHandler } from "express";
import cors from "cors";
import helmet from "helmet";
import rateLimit from "express-rate-limit";
import pinoHttp from "pino-http";
import { ZodError } from "zod";
import { config, corsOrigins } from "./lib/config.js";
import { logger, redactSecrets } from "./lib/logger.js";
import { AppError } from "./lib/errors.js";
import { isJobPoll, isOrderProgressPoll } from "./lib/consoleJobs.js";

import { authRouter } from "./modules/auth/auth.routes.js";
import { adminRouter } from "./modules/admins/admin.routes.js";
import { licenseRouter } from "./modules/licenses/license.routes.js";
import { clientRouter } from "./modules/clients/client.routes.js";
import { provisioningRouter } from "./modules/provisioning/provisioning.routes.js";
import { transferRouter } from "./modules/transfer/transfer.routes.js";
import { subscriptionRouter } from "./modules/subscriptions/subscription.routes.js";
import { notificationRouter } from "./modules/notifications/notification.routes.js";
import { auditRouter } from "./modules/audit/audit.routes.js";
import { orderRouter } from "./modules/orders/order.routes.js";
import { projectsRouter } from "./modules/projects/projects.routes.js";
import { systemDomainsRouter } from "./modules/systemDomains/systemDomain.routes.js";
import { dnsAccountsRouter } from "./modules/dnsAccounts/dnsAccount.routes.js";
import { settingsRouter } from "./modules/settings/settings.routes.js";
import { migrationsRouter } from "./modules/migrations/migration.routes.js";
import { proxiesRouter } from "./modules/proxies/proxy.routes.js";
import { poolAuditRouter } from "./modules/poolAudit/poolAudit.routes.js";
import { domainsRouter } from "./modules/domains/domains.routes.js";
import { staffRouter } from "./modules/staff/staff.routes.js";
import { employeesRouter } from "./modules/employees/employees.routes.js";
import { billingRouter } from "./modules/billing/billing.routes.js";
import { jobsRouter } from "./modules/jobs/jobs.routes.js";
import { stripeWebhookController } from "./modules/billing/billing.controller.js";
import { asyncHandler } from "./lib/asyncHandler.js";

export function createApp() {
  const app = express();

  app.set("trust proxy", 1);
  app.use(helmet());
  app.use(
    cors({
      origin: corsOrigins,
      credentials: true,
    }),
  );
  // Stripe webhook needs the raw body for signature verification — must be
  // registered BEFORE express.json() applies the body parser.
  app.post(
    "/api/billing/stripe/webhook",
    express.raw({ type: "application/json" }),
    asyncHandler(stripeWebhookController),
  );

  app.use(express.json({ limit: "1mb" }));
  // The console polls a running job, and an order's progress, every few seconds; one log
  // line per poll is noise.
  const isPoll = (method: string, url: string) => isJobPoll(method, url) || isOrderProgressPoll(method, url);
  app.use(pinoHttp({ logger, autoLogging: { ignore: (req) => isPoll(req.method ?? "", req.url ?? "") } }));

  // Global rate limiter
  app.use(
    rateLimit({
      windowMs: 60 * 1000,
      max: 200,
      standardHeaders: true,
      legacyHeaders: false,
      // Polls of a running job or of an order's progress are cheap and frequent; they must
      // not use up the budget.
      skip: (req) => isPoll(req.method, req.originalUrl),
    }),
  );

  // Stricter rate limit for write operations (an order's progress page polls a read under
  // /api/orders every 3 seconds: not counted)
  const writeLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: 30,
    skip: (req) => isOrderProgressPoll(req.method, req.originalUrl),
  });

  // DNS accounts: writes share the write budget; reads only count toward the global
  // limit. A lookup asks every account's provider, so it has a budget of its own: New
  // Order's "Check DNS" asks up to 50 domains in a row, and must not use up the write
  // budget the order itself needs a moment later.
  const dnsLookupLimiter = rateLimit({ windowMs: 60 * 1000, max: 60 });
  const dnsAccountsLimiter: RequestHandler = (req, res, next) => {
    if (req.method === "GET") return next();
    if (req.method === "POST" && req.path === "/lookup") return dnsLookupLimiter(req, res, next);
    return writeLimiter(req, res, next);
  };

  app.get("/healthz", (_req, res) => {
    res.json({ status: "ok", env: config.NODE_ENV });
  });

  app.use("/auth", authRouter);
  app.use("/api/admins", adminRouter);
  app.use("/api/licenses", licenseRouter);
  app.use("/api/clients", clientRouter);
  app.use("/api/projects", projectsRouter);
  app.use("/api/orders", writeLimiter, orderRouter);
  app.use("/api/domains", domainsRouter);
  app.use("/api/staff", staffRouter);
  app.use("/api/employees", employeesRouter);
  app.use("/api/billing", billingRouter);
  app.use("/api/provisioning", writeLimiter, provisioningRouter);
  app.use("/api/transfer", writeLimiter, transferRouter);
  app.use("/api/subscriptions", subscriptionRouter);
  app.use("/api/notifications", notificationRouter);
  app.use("/api/audit", auditRouter);
  app.use("/api/system-domains", writeLimiter, systemDomainsRouter);
  app.use("/api/dns-accounts", dnsAccountsLimiter, dnsAccountsRouter);
  app.use("/api/settings", writeLimiter, settingsRouter);
  app.use("/api/migrations", migrationsRouter);
  app.use("/api/proxies", writeLimiter, proxiesRouter);
  app.use("/api/pool-audit", poolAuditRouter);
  app.use("/api/jobs", jobsRouter);

  app.use((_req, res) => {
    res.status(404).json({ error: "not found" });
  });

  const errorHandler: ErrorRequestHandler = (err, req, res, _next) => {
    if (err instanceof ZodError) {
      const first = err.issues[0];
      res.status(400).json({
        error: "VALIDATION_ERROR",
        // a readable line for the dashboard, e.g. "recoveryEmail: Invalid email"
        message: first ? `${first.path.join(".") || "input"}: ${first.message}` : "Invalid input",
        details: err.flatten(),
      });
      return;
    }
    if (err instanceof AppError) {
      res.status(err.statusCode).json({
        error: err.code,
        message: err.message,
        details: err.details,
      });
      return;
    }
    // bodies can carry passwords and DNS account keys: never logged as sent
    logger.error({ err, url: req.url, body: redactSecrets(req.body) }, "unhandled error");
    const errAny = err as { message?: string; code?: string; meta?: unknown };
    if (config.NODE_ENV === "development") {
      res.status(500).json({
        error: "INTERNAL_ERROR",
        message: errAny.message ?? "internal server error",
        prismaCode: errAny.code,
        meta: errAny.meta,
      });
      return;
    }
    res.status(500).json({ error: "INTERNAL_ERROR", message: "internal server error" });
  };
  app.use(errorHandler);

  return app;
}
