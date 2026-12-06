import pino from "pino";
import { config } from "./config.js";

export const logger = pino({
  level: config.LOG_LEVEL,
  // pino-http logs every request's headers: the staff's bearer token must not reach the logs
  redact: { paths: ["req.headers.authorization", "req.headers.cookie", 'res.headers["set-cookie"]'], censor: "[redacted]" },
  transport:
    config.NODE_ENV === "development"
      ? {
          target: "pino-pretty",
          options: { colorize: true, translateTime: "HH:MM:ss.l" },
        }
      : undefined,
});

/**
 * Field names whose values are secrets in request bodies: passwords (users, pools,
 * consolePassword), DNS account credentials (the whole object), API keys and tokens
 * (cloudflare_api_key, apiToken, apiSecret), and the bulk-import CSV, which can hold
 * passwords.
 */
const SECRET_KEY = /pass(word)?|secret|token|api[_-]?key|credential|private[_-]?key|authorization|cookie|^csv$/i;

/**
 * A copy of `value` safe to log: every field whose name looks like a secret is replaced
 * by "[redacted]", at any depth (arrays included). Strings, numbers and other fields are
 * kept, so the log still shows what was asked.
 */
export function redactSecrets(value: unknown, depth = 0): unknown {
  if (value === null || typeof value !== "object") return value;
  // a deeper body is cut rather than walked (a log line, not a dump)
  if (depth > 8) return "[too deep]";
  if (Array.isArray(value)) return value.map((v) => redactSecrets(v, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    out[k] = SECRET_KEY.test(k) ? "[redacted]" : redactSecrets(v, depth + 1);
  }
  return out;
}
