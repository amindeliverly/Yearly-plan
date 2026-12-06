// DNS accounts API (modules/dnsAccounts): the service directly, then the routes over HTTP.
// Cloudflare's API is faked (installFakeFetch); nothing reaches the network.
import type { AddressInfo } from "node:net";
import { check, section, summary, throwsAsync, installFakeFetch, json } from "../lib/check";
import { prisma } from "../../src/lib/database";
import { openJson, sealJson } from "../../src/lib/secretBox";
import { getSetting, setSetting } from "../../src/modules/settings/settings.service";
import {
  createDnsAccount,
  deleteDnsAccount,
  listDnsAccounts,
  listDnsProviders,
  lookupDnsDomain,
  testDnsAccount,
  updateDnsAccount,
  type DnsActor,
} from "../../src/modules/dnsAccounts/dnsAccount.service";

const TOKEN_A = "cfTokenAAAA-1111-aaaa-secretA9z1";
const TOKEN_B = "cfTokenBBBB-2222-bbbb-secretB8y2";
const TOKEN_NEW = "cfTokenNEWW-3333-cccc-secretN7x3";
const TOKEN_BAD = "cfTokenBADD-4444-dddd-secretX6w4";
const GLOBAL_KEY = "globalKeyEEEE5555eeeesecretG5v5";
const EMAIL = "ops@deliverly.test";
const SECRETS = [TOKEN_A, TOKEN_B, TOKEN_NEW, TOKEN_BAD, GLOBAL_KEY];

const actor: DnsActor = { id: "staff-1", email: "tester@deliverly.test", ip: "127.0.0.1" };

// ── Fake Cloudflare ──────────────────────────────────────────────────────────
const goodSecrets = new Set([TOKEN_A, TOKEN_B, TOKEN_NEW, GLOBAL_KEY]);
const cfCalls: Array<{ path: string; secret: string; rowsAtCall: number }> = [];
const realFetch = globalThis.fetch;

function cfAuth(h: Headers): { ok: boolean; secret: string; email?: string } {
  const bearer = (h.get("authorization") ?? "").replace(/^Bearer\s+/i, "");
  if (bearer) return { ok: goodSecrets.has(bearer), secret: bearer };
  const key = h.get("x-auth-key") ?? "";
  const email = h.get("x-auth-email") ?? "";
  return { ok: goodSecrets.has(key) && email === EMAIL, secret: key, email };
}

const restoreFetch = installFakeFetch(async (req) => {
  if (req.url.hostname === "127.0.0.1") {
    // the HTTP section talks to our own app
    const hasBody = req.method !== "GET" && req.method !== "HEAD" && req.body !== "";
    return realFetch(req.url, { method: req.method, headers: req.headers, body: hasBody ? req.body : undefined });
  }
  if (req.url.hostname !== "api.cloudflare.com") throw new Error(`test tried to reach ${req.url.host}`);
  const a = cfAuth(req.headers);
  cfCalls.push({ path: req.url.pathname, secret: a.secret, rowsAtCall: await prisma.dnsAccount.count() });
  if (!a.ok) {
    return json(a.email !== undefined ? 403 : 401, {
      success: false,
      errors: [{ code: 10000, message: "Authentication error" }],
      messages: [],
      result: null,
    });
  }
  const p = req.url.pathname.replace(/^\/client\/v4/, "");
  if (p === "/user/tokens/verify") {
    return json(200, { success: true, errors: [], messages: [], result: { id: "tok-1", status: "active" } });
  }
  if (p === "/user") {
    return json(200, { success: true, errors: [], messages: [], result: { id: "user-1", email: a.email ?? EMAIL } });
  }
  if (p === "/zones") {
    const name = req.url.searchParams.get("name");
    const zones =
      name === "lookup-test.com" || name === null
        ? [{ id: "zone-1", name: "lookup-test.com", status: "active", name_servers: ["a.ns.cloudflare.com"] }]
        : [];
    return json(200, {
      success: true,
      errors: [],
      messages: [],
      result: zones,
      result_info: { page: 1, per_page: 50, count: zones.length, total_count: zones.length, total_pages: 1 },
    });
  }
  return json(404, { success: false, errors: [{ code: 7003, message: "No route for that URI" }], messages: [], result: null });
});

// ── Helpers ──────────────────────────────────────────────────────────────────
type AppErr = Error & { statusCode?: number; code?: string };
const statusOf = (e: Error | null) => (e as AppErr | null)?.statusCode;
const noSecretIn = (text: string) => !SECRETS.some((s) => text.includes(s));

async function cleanup() {
  await prisma.orderDomain.deleteMany({ where: { order: { orderNumber: { startsWith: "DNSAPI-" } } } });
  await prisma.order.deleteMany({ where: { orderNumber: { startsWith: "DNSAPI-" } } });
  await prisma.dnsAccount.deleteMany({});
  await prisma.client.deleteMany({ where: { email: { endsWith: "@dnsapi.test" } } });
  await prisma.auditLog.deleteMany({ where: { eventType: { startsWith: "dns_account." } } });
  await prisma.setting.deleteMany({ where: { key: { in: ["cloudflare_api_email", "cloudflare_api_key"] } } });
}

async function activeDefaults(provider: string) {
  return prisma.dnsAccount.findMany({ where: { provider, active: true, isDefault: true }, select: { id: true } });
}

async function main() {
  await cleanup();

  section("providers");
  const providers = listDnsProviders();
  check("10 providers", providers.length === 10, providers.length);
  const cf = providers.find((p) => p.kind === "cloudflare");
  check("cloudflare is tested", cf?.tested === true);
  check("cloudflare modes token + global_key", cf?.modes.map((m) => m.id).join(",") === "token,global_key");
  check(
    "provider info has exactly the frontend's keys",
    Object.keys(cf ?? {}).sort().join(",") === "docsUrl,kind,label,minTtl,modes,setup,tested",
    Object.keys(cf ?? {}),
  );

  section("create: validation (nothing reaches the provider)");
  const callsBefore = cfCalls.length;
  let e = await throwsAsync(() => createDnsAccount({ provider: "route53", label: "x", credentials: {} }, actor));
  check("unknown provider -> 400", statusOf(e) === 400, e?.message);
  e = await throwsAsync(() =>
    createDnsAccount({ provider: "cloudflare", label: "x", authType: "nope", credentials: { apiToken: TOKEN_A } }, actor),
  );
  check("unknown authType -> 400", statusOf(e) === 400, e?.message);
  e = await throwsAsync(() =>
    createDnsAccount({ provider: "cloudflare", label: "x", authType: "global_key", credentials: { apiKey: GLOBAL_KEY } }, actor),
  );
  check("missing required field -> 400", statusOf(e) === 400 && /email/i.test(e?.message ?? ""), e?.message);
  e = await throwsAsync(() =>
    createDnsAccount({ provider: "cloudflare", label: "x", credentials: { apiToken: "   " } }, actor),
  );
  check("blank secret -> 400", statusOf(e) === 400, e?.message);
  e = await throwsAsync(() =>
    createDnsAccount({ provider: "cloudflare", label: "y".repeat(81), credentials: { apiToken: TOKEN_A } }, actor),
  );
  check("label over 80 chars -> 400", statusOf(e) === 400, e?.message);
  e = await throwsAsync(() =>
    createDnsAccount({ provider: "cloudflare", label: "x", credentials: { apiToken: TOKEN_A }, clientId: "no-such-client" }, actor),
  );
  check("unknown clientId -> 400", statusOf(e) === 400, e?.message);
  check("no provider call for invalid input", cfCalls.length === callsBefore, cfCalls.slice(callsBefore));
  check("nothing saved", (await prisma.dnsAccount.count()) === 0);

  section("create: a rejected key saves nothing");
  e = await throwsAsync(() =>
    createDnsAccount({ provider: "cloudflare", label: "Bad", credentials: { apiToken: TOKEN_BAD } }, actor),
  );
  check("rejected key -> 400", statusOf(e) === 400, e?.message);
  check("error names the provider", /cloudflare/i.test(e?.message ?? ""), e?.message);
  check("error never echoes the key", noSecretIn(e?.message ?? ""), e?.message);
  check("the provider was asked", cfCalls.some((c) => c.secret === TOKEN_BAD));
  check("no row saved", (await prisma.dnsAccount.count()) === 0);

  section("create: verifies first, stores only ciphertext");
  const firstCall = cfCalls.length;
  const a = await createDnsAccount(
    { provider: "cloudflare", label: "Our Cloudflare", credentials: { apiToken: `  ${TOKEN_A}  `, junk: "drop me" } },
    actor,
  );
  const verifyCalls = cfCalls.slice(firstCall).filter((c) => c.secret === TOKEN_A);
  check("verify called with the trimmed key", verifyCalls.length > 0, cfCalls.slice(firstCall));
  check("verify ran before the row was saved", verifyCalls.length > 0 && verifyCalls.every((c) => c.rowsAtCall === 0));
  const rawA = await prisma.dnsAccount.findUniqueOrThrow({ where: { id: a.id } });
  check("stored credentials are sealed (v1:)", rawA.credentials.startsWith("v1:"), rawA.credentials.slice(0, 8));
  check("stored credentials hold no plaintext key", !rawA.credentials.includes(TOKEN_A));
  const openedA = openJson<Record<string, string>>(rawA.credentials);
  check("decrypts to exactly the mode's fields", JSON.stringify(openedA) === JSON.stringify({ apiToken: TOKEN_A }), Object.keys(openedA));
  check("authType defaults to the first mode", a.authType === "token");
  check("hint masks the key", a.hint !== null && a.hint.endsWith(`key …${TOKEN_A.slice(-4)}`) && noSecretIn(a.hint), a.hint);
  check("first account of a provider is its default", a.isDefault === true);
  check("last check recorded", a.lastCheckOk === true && a.lastCheckedAt !== null && a.lastError === null);
  check("view has no credentials", !("credentials" in a));
  check("view is tested + providerLabel", a.tested === true && a.providerLabel === "Cloudflare");
  check("createdAt is an ISO string", typeof a.createdAt === "string" && !Number.isNaN(Date.parse(a.createdAt)));

  section("one default per provider");
  const client = await prisma.client.create({ data: { fullName: "Acme Ltd", email: "acme@dnsapi.test" } });
  const b = await createDnsAccount(
    {
      provider: "cloudflare",
      label: "Acme's Cloudflare",
      authType: "global_key",
      credentials: { email: EMAIL, apiKey: GLOBAL_KEY },
      clientId: client.id,
    },
    actor,
  );
  check("second account is not the default", b.isDefault === false);
  check("global key hint names whose key it is", b.hint === `${EMAIL} · key …${GLOBAL_KEY.slice(-4)}`, b.hint);
  check("client name shown", b.clientId === client.id && b.clientName === "Acme Ltd", b);
  check("still one default", (await activeDefaults("cloudflare")).map((r) => r.id).join() === a.id);

  e = await throwsAsync(() => updateDnsAccount(b.id, { isDefault: true }, actor));
  check("a client's key can't be the default -> 400", statusOf(e) === 400, e?.message);
  check("  the default stays ours", (await activeDefaults("cloudflare")).map((r) => r.id).join() === a.id);

  const c = await createDnsAccount(
    { provider: "cloudflare", label: "Third", credentials: { apiToken: TOKEN_B }, isDefault: true },
    actor,
  );
  check("create with isDefault takes over", c.isDefault === true);
  check("exactly one default after create", (await activeDefaults("cloudflare")).map((r) => r.id).join() === c.id);

  const cOff = await updateDnsAccount(c.id, { active: false }, actor);
  const afterOff = await activeDefaults("cloudflare");
  check("turning off the default unsets it", cOff.active === false && cOff.isDefault === false, cOff);
  check("default handed to another active account", afterOff.length === 1 && afterOff[0]!.id !== c.id, afterOff);

  e = await throwsAsync(() => updateDnsAccount(c.id, { isDefault: true }, actor));
  check("an inactive account can't be the default -> 400", statusOf(e) === 400, e?.message);
  const cOn = await updateDnsAccount(c.id, { active: true }, actor);
  check("turning it back on does not steal the default", cOn.isDefault === false && (await activeDefaults("cloudflare")).length === 1);

  const holder = (await activeDefaults("cloudflare"))[0]!.id;
  const unset = await updateDnsAccount(holder, { isDefault: false }, actor);
  const afterUnset = await activeDefaults("cloudflare");
  check("un-defaulting hands it over", unset.isDefault === false && afterUnset.length === 1 && afterUnset[0]!.id !== holder, afterUnset);

  const relabel = await updateDnsAccount(a.id, { label: "  Main CF  " }, actor);
  check("label trimmed and saved", relabel.label === "Main CF");
  e = await throwsAsync(() => updateDnsAccount("missing-id", { label: "x" }, actor));
  check("PATCH of a missing account -> 404", statusOf(e) === 404);

  section("list never returns credentials");
  const list = await listDnsAccounts();
  const listJson = JSON.stringify(list);
  check("encryptionReady true", list.encryptionReady === true);
  check("3 accounts", list.items.length === 3, list.items.length);
  check("no credentials field", list.items.every((i) => !("credentials" in i)));
  check("no plaintext secret anywhere", noSecretIn(listJson));
  check("no ciphertext anywhere", !listJson.includes("v1:"));
  check("default listed first", list.items[0]!.isDefault === true);
  check(
    "item has the frontend's keys",
    Object.keys(list.items[0]!).sort().join(",") ===
      "active,authType,clientId,clientName,createdAt,domainsInUse,hint,id,isDefault,label,lastCheckOk,lastCheckedAt,lastError,provider,providerLabel,tested",
    Object.keys(list.items[0]!),
  );

  section("PATCH credential replacement re-verifies");
  const before = await prisma.dnsAccount.findUniqueOrThrow({ where: { id: a.id } });
  e = await throwsAsync(() => updateDnsAccount(a.id, { authType: "token", credentials: { apiToken: TOKEN_BAD } }, actor));
  const afterBad = await prisma.dnsAccount.findUniqueOrThrow({ where: { id: a.id } });
  check("rejected replacement -> 400", statusOf(e) === 400, e?.message);
  check("rejected replacement never echoes the key", noSecretIn(e?.message ?? ""));
  check("rejected replacement keeps the old key", afterBad.credentials === before.credentials && afterBad.hint === before.hint);
  e = await throwsAsync(() => updateDnsAccount(a.id, { authType: "global_key" }, actor));
  check("authType without credentials -> 400", statusOf(e) === 400, e?.message);
  const callsBeforeNew = cfCalls.length;
  const replaced = await updateDnsAccount(a.id, { authType: "token", credentials: { apiToken: TOKEN_NEW } }, actor);
  const afterNew = await prisma.dnsAccount.findUniqueOrThrow({ where: { id: a.id } });
  check("new key verified with the provider", cfCalls.slice(callsBeforeNew).some((x) => x.secret === TOKEN_NEW));
  check("new key stored sealed", afterNew.credentials.startsWith("v1:") && !afterNew.credentials.includes(TOKEN_NEW));
  check("new key decrypts", openJson<Record<string, string>>(afterNew.credentials).apiToken === TOKEN_NEW);
  check("hint follows the new key", replaced.hint?.endsWith(`…${TOKEN_NEW.slice(-4)}`), replaced.hint);
  const switched = await updateDnsAccount(
    a.id,
    { authType: "global_key", credentials: { email: EMAIL, apiKey: GLOBAL_KEY } },
    actor,
  );
  check("key type can change with the key", switched.authType === "global_key");
  await updateDnsAccount(a.id, { authType: "token", credentials: { apiToken: TOKEN_A } }, actor);

  section("test (needs lib/dns/accounts.ts loadDnsAccount + Cloudflare adapter)");
  try {
    const ok = await testDnsAccount(a.id, actor);
    check("test ok stores lastCheckOk true", ok.lastCheckOk === true && ok.lastError === null, ok);
    goodSecrets.delete(TOKEN_A); // the key gets revoked at Cloudflare
    const bad = await testDnsAccount(a.id, actor);
    check("revoked key: lastCheckOk false", bad.lastCheckOk === false, bad);
    check("revoked key: error stored", !!bad.lastError, bad.lastError);
    check("revoked key: error has no secret", noSecretIn(bad.lastError ?? ""), bad.lastError);
    goodSecrets.add(TOKEN_A);
  } catch (err) {
    check("test endpoint runs", false, String((err as Error).message));
  }
  e = await throwsAsync(() => testDnsAccount("missing-id", actor));
  check("test of a missing account -> 404", statusOf(e) === 404);

  section("lookup (needs lib/dns/resolve.ts lookupDomain)");
  e = await throwsAsync(() => lookupDnsDomain("not a domain"));
  check("invalid domain -> 400", statusOf(e) === 400, e?.message);
  e = await throwsAsync(() => lookupDnsDomain("https://x.com/"));
  check("URL is not a domain -> 400", statusOf(e) === 400, e?.message);
  try {
    const r = await lookupDnsDomain(" Lookup-Test.COM. ");
    check("lookup normalises the domain", r.domain === "lookup-test.com", r.domain);
    check("lookup finds the zone", r.matches.some((m) => m.zoneName === "lookup-test.com"), r);
    check("lookup answer has no secret", noSecretIn(JSON.stringify(r)));
  } catch (err) {
    check("lookup runs", false, String((err as Error).message));
  }

  section("delete refused while in use");
  const order = await prisma.order.create({
    data: {
      orderNumber: "DNSAPI-1",
      clientId: client.id,
      subscriptionType: "business_starter",
      totalSeats: 1,
      startDate: new Date(),
      endDate: new Date(Date.now() + 365 * 864e5),
      renewalDate: new Date(Date.now() + 365 * 864e5),
    },
  });
  const live = await prisma.orderDomain.create({
    data: { orderId: order.id, domain: "live.dnsapi.test", seatsRequested: 1, status: "active", dnsAccountId: c.id },
  });
  await prisma.orderDomain.create({
    data: { orderId: order.id, domain: "gone.dnsapi.test", seatsRequested: 1, status: "cancelled", dnsAccountId: c.id },
  });
  await prisma.orderDomain.create({
    data: {
      orderId: order.id,
      domain: "removed.dnsapi.test",
      seatsRequested: 1,
      status: "active",
      removedAt: new Date(),
      dnsAccountId: c.id,
    },
  });
  const inUse = (await listDnsAccounts()).items.find((i) => i.id === c.id);
  check("domainsInUse counts only live domains", inUse?.domainsInUse === 1, inUse?.domainsInUse);
  e = await throwsAsync(() => deleteDnsAccount(c.id, actor));
  check("delete in use -> 409", statusOf(e) === 409, e?.message);
  check("409 message says why", /order domain/i.test(e?.message ?? ""), e?.message);
  check("row still there", (await prisma.dnsAccount.count({ where: { id: c.id } })) === 1);
  await prisma.orderDomain.update({ where: { id: live.id }, data: { status: "cancelled" } });
  const delC = await deleteDnsAccount(c.id, actor);
  check("delete once unused", delC.ok === true && (await prisma.dnsAccount.count({ where: { id: c.id } })) === 0);
  check("order domains keep their rows (FK set null)", (await prisma.orderDomain.count({ where: { orderId: order.id } })) === 3);

  section("deleting the default hands it over");
  const def = (await activeDefaults("cloudflare"))[0]!.id;
  const other = (await prisma.dnsAccount.findFirst({ where: { provider: "cloudflare", id: { not: def } } }))!.id;
  await deleteDnsAccount(def, actor);
  const afterDel = await activeDefaults("cloudflare");
  const otherRow = await prisma.dnsAccount.findUnique({ where: { id: other } });
  if (otherRow?.clientId) {
    check("only a client's key is left: no default (a client's key never is)", afterDel.length === 0, afterDel);
  } else {
    check("remaining account becomes the default", afterDel.length === 1 && afterDel[0]!.id === other, afterDel);
  }
  e = await throwsAsync(() => deleteDnsAccount("missing-id", actor));
  check("delete of a missing account -> 404", statusOf(e) === 404);

  section("deleting settings-cloudflare blanks the Settings key");
  await setSetting("cloudflare_api_email", EMAIL);
  await setSetting("cloudflare_api_key", GLOBAL_KEY);
  await prisma.dnsAccount.create({
    data: {
      id: "settings-cloudflare",
      provider: "cloudflare",
      label: "Our Cloudflare",
      credentials: sealJson({ email: EMAIL, apiKey: GLOBAL_KEY }),
      authType: "global_key",
      hint: `${EMAIL} · key …${GLOBAL_KEY.slice(-4)}`,
    },
  });
  await deleteDnsAccount("settings-cloudflare", actor);
  check("legacy row deleted", (await prisma.dnsAccount.count({ where: { id: "settings-cloudflare" } })) === 0);
  check("Settings email blanked", (await getSetting("cloudflare_api_email")) === "");
  check("Settings key blanked", (await getSetting("cloudflare_api_key")) === "");

  section("audit trail, never with secrets");
  const audits = await prisma.auditLog.findMany({ where: { eventType: { startsWith: "dns_account." } } });
  const types = new Set(audits.map((x) => x.eventType));
  for (const t of ["created", "updated", "key_replaced", "tested", "deleted"]) check(`audit dns_account.${t}`, types.has(`dns_account.${t}`));
  check("audit rows carry the actor", audits.every((x) => x.actorEmail === actor.email && x.targetType === "dns_account"));
  check("audit payloads have id, label, provider", audits.every((x) => {
    const p = x.payload as Record<string, unknown> | null;
    return !!p && typeof p.id === "string" && typeof p.label === "string" && p.provider === "cloudflare";
  }));
  check("no secret in any audit row", noSecretIn(JSON.stringify(audits)));
  check("no ciphertext in any audit row", !JSON.stringify(audits).includes("v1:"));

  await httpSection();
}

// ── Routes over HTTP ─────────────────────────────────────────────────────────
async function httpSection() {
  section("routes over HTTP");
  const { createApp } = await import("../../src/app");
  const { signToken } = await import("../../src/modules/auth/auth.service");
  const server = createApp().listen(0, "127.0.0.1");
  await new Promise<void>((r) => server.once("listening", () => r()));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/dns-accounts`;
  const support = signToken({ sub: "staff-support", email: "support@deliverly.test", role: "support" });
  const admin = signToken({ sub: "staff-admin", email: "admin@deliverly.test", role: "admin" });
  const call = async (method: string, path: string, token: string | null, body?: unknown) => {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: {
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let data: unknown = text;
    try {
      data = JSON.parse(text);
    } catch {
      // not JSON
    }
    return { status: res.status, data: data as Record<string, unknown> & unknown[], text };
  };
  try {
    let r = await call("GET", "", null);
    check("no token -> 401", r.status === 401, r.status);
    r = await call("GET", "/providers", support);
    check("GET /providers (support) -> 200, 10 items", r.status === 200 && Array.isArray(r.data) && r.data.length === 10, r.status);
    r = await call("GET", "", support);
    check("GET / (support) -> 200 with items + encryptionReady", r.status === 200 && Array.isArray(r.data.items) && r.data.encryptionReady === true, r.text.slice(0, 200));
    check("GET / has no secret or ciphertext", noSecretIn(r.text) && !r.text.includes("v1:"));
    r = await call("POST", "", support, { provider: "cloudflare", label: "x", credentials: { apiToken: TOKEN_B } });
    check("POST / as support -> 403", r.status === 403, r.status);
    r = await call("POST", "", admin, { provider: "cloudflare", credentials: { apiToken: TOKEN_B } });
    check("POST / without label -> 400", r.status === 400 && r.data.error === "VALIDATION_ERROR", r.text);
    r = await call("POST", "", admin, { provider: "cloudflare", label: "Bad", credentials: { apiToken: TOKEN_BAD } });
    check("POST / with a rejected key -> 400, no secret", r.status === 400 && noSecretIn(r.text), r.text);
    r = await call("POST", "", admin, { provider: "cloudflare", label: "Over HTTP", credentials: { apiToken: TOKEN_B } });
    check("POST / (admin) -> 201", r.status === 201 && typeof r.data.id === "string", r.text);
    check("POST / answer has no secret", noSecretIn(r.text) && !r.text.includes("credentials"), r.text);
    const id = r.data.id as string;
    r = await call("PATCH", `/${id}`, admin, { label: "Renamed" });
    check("PATCH /:id -> 200", r.status === 200 && r.data.label === "Renamed", r.text);
    r = await call("PATCH", `/${id}`, support, { label: "Nope" });
    check("PATCH /:id as support -> 403", r.status === 403, r.status);
    r = await call("POST", "/lookup", support, { domain: "not a domain" });
    check("POST /lookup invalid -> 400", r.status === 400, r.text);
    r = await call("POST", `/${id}/test`, admin);
    check("POST /:id/test -> 200 (needs dns-core)", r.status === 200 && r.data.id === id, r.text.slice(0, 200));
    const domain = await prisma.orderDomain.findFirst({ where: { order: { orderNumber: "DNSAPI-1" } } });
    await prisma.orderDomain.update({ where: { id: domain!.id }, data: { status: "active", dnsAccountId: id } });
    r = await call("DELETE", `/${id}`, admin);
    check("DELETE in use -> 409", r.status === 409 && r.data.error === "CONFLICT", r.text);
    await prisma.orderDomain.update({ where: { id: domain!.id }, data: { status: "cancelled" } });
    r = await call("DELETE", `/${id}`, admin);
    check("DELETE /:id -> 200 { ok: true }", r.status === 200 && r.data.ok === true, r.text);
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
}

main()
  .catch((err) => check("no crash", false, String(err?.stack ?? err)))
  .finally(async () => {
    try {
      await cleanup();
    } catch (err) {
      check("cleanup", false, String(err));
    }
    restoreFetch();
    await prisma.$disconnect();
    summary();
    process.exit(process.exitCode ?? 0);
  });
