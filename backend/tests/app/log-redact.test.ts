// Secrets in request bodies never reach the logs: redactSecrets, and the app's error
// handler on an unexpected failure while a DNS account key is being saved. Cloudflare's
// API is faked (installFakeFetch); only our own app on 127.0.0.1 is called for real.
import type { AddressInfo } from "node:net";
import { check, installFakeFetch, json, section, summary } from "../lib/check";
import { prisma } from "../../src/lib/database";
import { logger, redactSecrets } from "../../src/lib/logger";

const API_TOKEN = "cfTokenLOGS-9999-zzzz-secretL0g9";
const PASSWORD = "Pool-Passw0rd!-secret";
const CF_KEY = "globalKeyLOGS0000secretK3y";

const realFetch = globalThis.fetch;

async function main() {
  section("redactSecrets");
  const body = {
    provider: "cloudflare",
    label: "Our Cloudflare",
    credentials: { email: "ops@deliverly.test", apiKey: CF_KEY },
    password: PASSWORD,
    consolePassword: PASSWORD,
    cloudflare_api_key: CF_KEY,
    csv: `displayName,primaryEmail,password\nA,a@x.test,${PASSWORD}`,
    domains: [{ domain: "acme.test", users: [{ emailPrefix: "ceo", fullName: "Ann", password: PASSWORD }] }],
  };
  const r = redactSecrets(body) as Record<string, unknown>;
  const text = JSON.stringify(r);
  check("no secret left anywhere", !text.includes(CF_KEY) && !text.includes(PASSWORD), r);
  check("credentials replaced whole", r.credentials === "[redacted]");
  check("csv replaced", r.csv === "[redacted]");
  check("nested user password replaced", text.includes('"password":"[redacted]"') && text.includes('"emailPrefix":"ceo"'));
  check("ordinary fields kept", r.provider === "cloudflare" && r.label === "Our Cloudflare");
  check("input left as it was", body.credentials.apiKey === CF_KEY && body.password === PASSWORD);
  check("non-objects pass through", redactSecrets("x") === "x" && redactSecrets(null) === null && redactSecrets(undefined) === undefined);

  section("unhandled error while saving a DNS account");
  const restoreFetch = installFakeFetch(async (req) => {
    if (req.url.hostname === "127.0.0.1") {
      const hasBody = req.method !== "GET" && req.method !== "HEAD" && req.body !== "";
      return realFetch(req.url, { method: req.method, headers: req.headers, body: hasBody ? req.body : undefined });
    }
    if (req.url.hostname !== "api.cloudflare.com") throw new Error(`test tried to reach ${req.url.host}`);
    if (req.url.pathname.endsWith("/user/tokens/verify")) {
      return json(200, { success: true, errors: [], messages: [], result: { id: "tok-1", status: "active" } });
    }
    return json(404, { success: false, errors: [{ code: 7003, message: "No route" }], messages: [], result: null });
  });
  // the database can't start the transaction (a busy pool): a plain Error, not an AppError
  const p = prisma as unknown as { $transaction: (...a: unknown[]) => Promise<unknown> };
  const realTx = p.$transaction;
  p.$transaction = async () => {
    throw new Error("Transaction API error: Unable to start a transaction in the given time.");
  };
  const logged: unknown[] = [];
  const l = logger as unknown as { error: (...a: unknown[]) => void };
  const realError = l.error;
  l.error = (...a: unknown[]) => {
    logged.push(a);
  };

  const { createApp } = await import("../../src/app");
  const { signToken } = await import("../../src/modules/auth/auth.service");
  const server = createApp().listen(0, "127.0.0.1");
  await new Promise<void>((res) => server.once("listening", () => res()));
  try {
    const admin = signToken({ sub: "staff-admin", email: "admin@deliverly.test", role: "admin" });
    const res = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/dns-accounts`, {
      method: "POST",
      headers: { Authorization: `Bearer ${admin}`, "Content-Type": "application/json" },
      body: JSON.stringify({ provider: "cloudflare", label: "Logs test", authType: "token", credentials: { apiToken: API_TOKEN } }),
    });
    const answer = await res.text();
    check("answered 500", res.status === 500, { status: res.status, answer });
    check("the answer names no secret", !answer.includes(API_TOKEN));
    const entry = logged.find((a) => Array.isArray(a) && a[1] === "unhandled error") as [Record<string, unknown>, string] | undefined;
    check("the error was logged", !!entry, logged.length);
    const line = JSON.stringify(entry?.[0]?.body ?? null);
    check("logged body has no key", !!entry && !line.includes(API_TOKEN), line);
    check("logged body still shows the request", line.includes('"label":"Logs test"') && line.includes('"credentials":"[redacted]"'), line);
  } finally {
    l.error = realError;
    p.$transaction = realTx;
    restoreFetch();
    await new Promise<void>((res) => server.close(() => res()));
  }
}

main()
  .catch((e) => check("no crash", false, String(e?.stack ?? e)))
  .finally(async () => {
    await prisma.dnsAccount.deleteMany({ where: { label: "Logs test" } }).catch(() => {});
    await prisma.$disconnect();
    summary();
    process.exit(process.exitCode ?? 0);
  });
