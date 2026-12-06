import "dotenv/config";
import { z } from "zod";

const envSchema = z.object({
  NODE_ENV: z.enum(["development", "production", "test"]).default("development"),
  PORT: z.coerce.number().default(3000),
  LOG_LEVEL: z.string().default("info"),

  DATABASE_URL: z.string().url(),
  REDIS_URL: z.string().url(),

  CREDENTIAL_SOURCE: z.enum(["vault", "file"]).default("file"),
  VAULT_ADDR: z.string().url().optional(),
  VAULT_TOKEN: z.string().optional(),
  VAULT_SECRET_PATH: z.string().optional(),
  GOOGLE_SERVICE_ACCOUNT_KEY_PATH: z.string().optional(),

  // 32 bytes, as 64 hex characters or base64: encrypts saved DNS-account and tool
  // credentials (lib/secretBox.ts). Without it those features refuse to save or read.
  // Back it up: if it is lost, every saved key is lost with it.
  DATA_ENCRYPTION_KEY: z.string().optional(),

  GOOGLE_OAUTH_CLIENT_ID: z.string().min(1),
  GOOGLE_OAUTH_CLIENT_SECRET: z.string().min(1),
  GOOGLE_OAUTH_REDIRECT_URI: z.string().url(),

  JWT_SECRET: z.string().min(16),
  JWT_EXPIRES_IN: z.string().default("8h"),

  GOOGLE_WORKSPACE_SKU_ID: z.string().default("Google-Apps-For-Business"),
  GOOGLE_WORKSPACE_PRODUCT_ID: z.string().default("Google-Apps"),

  SMTP_HOST: z.string().optional(),
  SMTP_PORT: z.coerce.number().default(587),
  SMTP_USER: z.string().optional(),
  SMTP_PASS: z.string().optional(),
  SMTP_FROM: z.string().optional(),
  SLACK_WEBHOOK_URL: z.string().optional(),

  LICENSE_SYNC_CRON: z.string().default("*/30 * * * *"),
  RENEWAL_REMINDER_CRON: z.string().default("0 8 * * *"),
  LOW_LICENSE_THRESHOLD: z.coerce.number().default(3),

  FRONTEND_URL: z.string().url().default("http://localhost:5173"),
  CORS_ORIGINS: z.string().default("http://localhost:5173"),
  CANCEL_UNDO_WINDOW_SECONDS: z.coerce.number().default(900),

  STRIPE_SECRET_KEY: z.string().optional(),
  STRIPE_WEBHOOK_SECRET: z.string().optional(),
  STRIPE_API_VERSION: z.string().default("2024-06-20"),

  // Billing lifecycle (days)
  BILLING_NEW_ORDER_SUSPEND_DAYS: z.coerce.number().default(7),
  BILLING_NEW_ORDER_DELETE_DAYS: z.coerce.number().default(9),
  BILLING_RENEWAL_SUSPEND_DAYS: z.coerce.number().default(3),
  BILLING_RENEWAL_DELETE_DAYS: z.coerce.number().default(7),
});

const parsed = envSchema.safeParse(process.env);

if (!parsed.success) {
  console.error("Invalid environment variables:", parsed.error.format());
  throw new Error("Environment validation failed");
}

export const config = parsed.data;

export const corsOrigins = config.CORS_ORIGINS.split(",").map((s) => s.trim());

export const googleApiScopes = [
  "https://www.googleapis.com/auth/admin.directory.user",
  "https://www.googleapis.com/auth/admin.directory.domain",
  "https://www.googleapis.com/auth/admin.directory.customer",
  "https://www.googleapis.com/auth/apps.licensing",
  "https://www.googleapis.com/auth/siteverification",
];
