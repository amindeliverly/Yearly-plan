import path from "node:path";
import fs from "node:fs";
import { chromium, type BrowserContext, type Page } from "playwright";
import { prisma } from "../../lib/database.js";
import { logger } from "../../lib/logger.js";

// ─────────────────────────────────────────────────────────────────────────────
// Change primary domain — browser automation.
//
// Google exposes NO API to change a workspace's primary domain; it can only be
// done through the Admin Console UI. This service drives that UI with Playwright
// + real Google Chrome (channel: "chrome"). Headless Chrome is routinely blocked
// on Google sign-in, so in production we run headed under Xvfb (a virtual X
// display) — see the Dockerfile / worker command.
//
// Two entry points:
//   changePrimaryDomain(...)   — assumes the target is already verified.
//   verifyAndMakePrimary(...)  — clicks "Verify domain" first (best effort), then
//                                swaps; uses the change-primary dropdown itself as
//                                the verification gate (returns "waiting" if the
//                                sub-domain isn't selectable yet). This removes the
//                                slow Directory-API poll from the critical path.
// ─────────────────────────────────────────────────────────────────────────────

export type ProxyConfig = { server: string; username?: string; password?: string };

export type PrimaryDomainResult = {
  ok: boolean;
  message: string;
  shots: string[];
  finalUrl?: string;
};

export type SwapStatus = "swapped" | "waiting_verification" | "blocked" | "error";
export type VerifySwapResult = { status: SwapStatus; message: string; shots: string[]; finalUrl?: string };

export type BrowserCreds = {
  loginEmail: string;
  password: string;
  recoveryEmail?: string | null;
  /** stable key (usually adminAccountId) for the persistent profile + shot dirs */
  profileKey?: string;
  headless?: boolean;
  proxy?: ProxyConfig | null;
};

export type ChangePrimaryOptions = BrowserCreds & { newPrimaryDomain: string };

const EMAIL_SEL =
  '#identifierId, input[type="email"], input[name="identifier"], input[autocomplete="username"]';

const PROFILE_ROOT = process.env.PD_PROFILE_DIR || "/app/.pd-profiles";
const SHOT_ROOT = process.env.PD_SHOT_DIR || "/app/.pd-shots";

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function makeShotter(shotDir: string, shots: string[]) {
  let step = 0;
  return async (page: Page, name: string) => {
    step += 1;
    const f = path.join(shotDir, `${String(step).padStart(2, "0")}-${name}.png`);
    try {
      await page.screenshot({ path: f });
      shots.push(f);
    } catch {
      /* ignore screenshot errors */
    }
  };
}

async function dumpInteractive(page: Page, label: string): Promise<void> {
  try {
    const texts = await page.evaluate(() => {
      // runs in the browser; use loosely-typed globals so the Node build (no DOM lib) compiles
      const doc: any = (globalThis as any).document;
      const out: string[] = [];
      const els = doc.querySelectorAll('button, a, [role="button"], [role="link"], input, [role="option"]');
      els.forEach((el: any) => {
        const r = el.getBoundingClientRect();
        if (r.width === 0 || r.height === 0) return;
        const t = (el.innerText || el.value || el.getAttribute("aria-label") || "")
          .trim()
          .replace(/\s+/g, " ");
        if (t) out.push(`${el.tagName.toLowerCase()}[${el.getAttribute("role") || ""}]: "${t.slice(0, 60)}"`);
      });
      return Array.from(new Set(out)).slice(0, 60);
    });
    logger.debug({ label, texts }, "primary-domain: visible interactive elements");
  } catch (e) {
    logger.debug({ label, err: (e as Error).message }, "primary-domain: dump failed");
  }
}

async function launch(creds: BrowserCreds, profileDir: string): Promise<BrowserContext> {
  const headless = creds.headless ?? process.env.PD_HEADLESS === "1";
  const ctx = await chromium.launchPersistentContext(profileDir, {
    headless,
    channel: "chrome",
    viewport: { width: 1280, height: 900 },
    proxy: creds.proxy ?? undefined,
    args: [
      "--disable-blink-features=AutomationControlled",
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-dev-shm-usage",
      "--no-sandbox",
      "--disable-setuid-sandbox",
    ],
  });
  await ctx.addInitScript(() => {
    Object.defineProperty(navigator, "webdriver", { get: () => undefined });
  });
  return ctx;
}

/**
 * Ensure we're signed in and sitting on the Manage-domains page. Returns "blocked"
 * when Google throws an unresolved challenge / hard block.
 */
async function signInAndOpenDomains(
  page: Page,
  creds: BrowserCreds,
  shot: (p: Page, n: string) => Promise<void>,
): Promise<"ok" | "blocked"> {
  await page.goto("https://admin.google.com/ac/domains/manage", { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(4000);
  await shot(page, "initial");
  const url = page.url();

  const needLogin =
    /accounts\.google\.com|\/signin|ServiceLogin/.test(url) &&
    (await page.locator(EMAIL_SEL).count()) > 0;

  if (needLogin) {
    const emailInput = page.locator(EMAIL_SEL).first();
    await emailInput.waitFor({ state: "visible", timeout: 20000 });
    await emailInput.fill(creds.loginEmail);
    await shot(page, "email-typed");
    await page
      .getByRole("button", { name: /^next$/i })
      .click()
      .catch(() => page.locator("#identifierNext").click());

    const pwInput = page.locator('input[type="password"]').first();
    await pwInput.waitFor({ state: "visible", timeout: 25000 });
    await page.waitForTimeout(800);
    await pwInput.fill(creds.password);
    await shot(page, "password-typed");
    await page
      .getByRole("button", { name: /^next$/i })
      .click()
      .catch(() => page.locator("#passwordNext").click());

    await page.waitForTimeout(6000);
    await shot(page, "after-login");

    // "Verify it's you" challenge (common from datacenter IPs). The automatable
    // path is "Confirm your recovery email" → type the account's recovery email.
    const onChallenge =
      /challenge|signin\/v2\/challenge|deniedsigninrejected/i.test(page.url()) ||
      (await page.getByText(/verify it.?s you/i).count()) > 0;
    if (onChallenge) {
      await shot(page, "challenge");
      const confirmOpt = page.getByText(/confirm your recovery email/i).first();
      if (creds.recoveryEmail && (await confirmOpt.count())) {
        await confirmOpt.click().catch(() => {});
        await page.waitForTimeout(3000);
        await shot(page, "recovery-select");
        const rInput = page.locator('input[type="email"], input[type="text"]').first();
        await rInput.waitFor({ state: "visible", timeout: 15000 });
        await rInput.fill(creds.recoveryEmail);
        await shot(page, "recovery-typed");
        await page
          .getByRole("button", { name: /^next$/i })
          .click()
          .catch(() => page.locator("#next, [type=submit]").first().click().catch(() => {}));
        await page.waitForTimeout(7000);
        await shot(page, "after-recovery");
      } else if (creds.recoveryEmail && (await page.getByText(/recovery email/i).count()) > 0) {
        // already on the recovery-email input (no selection screen)
        const rInput = page.locator('input[type="email"], input[type="text"]').first();
        await rInput.fill(creds.recoveryEmail);
        await shot(page, "recovery-typed");
        await page.getByRole("button", { name: /^next$/i }).click().catch(() => {});
        await page.waitForTimeout(7000);
        await shot(page, "after-recovery");
      }
    }

    // still stuck on a challenge/sign-in page → blocked (needs a different
    // recovery email, a proxy with a cleaner IP, or manual verification)
    if (/challenge|signin\/(v2\/)?(identifier|challenge)|rejected|ServiceLogin/i.test(page.url())) {
      await dumpInteractive(page, "still-blocked");
      return "blocked";
    }

    await page.goto("https://admin.google.com/ac/domains/manage", { waitUntil: "domcontentloaded" });
    await page.waitForTimeout(5000);
    await shot(page, "domains-page");
  }
  return "ok";
}

/** Drive the "Change primary domain" flow. Returns whether the target was selectable. */
async function doChangePrimary(
  page: Page,
  targetDomain: string,
  shot: (p: Page, n: string) => Promise<void>,
): Promise<"swapped" | "not_selectable" | "error"> {
  const changeLink = page.getByText(/change primary domain/i).first();
  await changeLink.waitFor({ state: "visible", timeout: 20000 });
  await changeLink.click();
  await page.waitForTimeout(2500);
  await shot(page, "change-clicked");

  const continueBtn = page.getByRole("button", { name: /continue/i }).first();
  if (await continueBtn.count()) {
    await continueBtn.click();
    await page.waitForTimeout(3000);
    await shot(page, "after-continue");
  }

  const domainField = page.getByRole("combobox", { name: /search for a domain/i }).first();
  await domainField.waitFor({ state: "visible", timeout: 15000 });
  await domainField.click();
  await domainField.press(process.platform === "darwin" ? "Meta+A" : "Control+A");
  await domainField.press("Backspace");
  await domainField.type(targetDomain, { delay: 60 });
  await page.waitForTimeout(2000);
  await shot(page, "domain-typed");

  // The dropdown lists only VERIFIED, selectable domains → this is our verify gate.
  const opt = page
    .getByRole("option", { name: new RegExp(`^${escapeRe(targetDomain)}$`, "i") })
    .first();
  if (!(await opt.count())) {
    await dumpInteractive(page, "no-option");
    // cancel out of the flow so the session is left clean
    await page.getByRole("button", { name: /^cancel$/i }).first().click().catch(() => {});
    return "not_selectable";
  }
  await opt.click();
  await page.waitForTimeout(1500);
  await shot(page, "domain-selected");

  const changeBtn = page.getByRole("button", { name: /change primary domain/i }).last();
  await changeBtn.waitFor({ state: "visible", timeout: 15000 });
  await changeBtn.click();
  await page.waitForTimeout(6000);
  await shot(page, "after-change");

  const success =
    (await page.getByText(/primary domain (is )?changed/i).count()) > 0 ||
    (await page.getByText(new RegExp(`changed to ${escapeRe(targetDomain)}`, "i")).count()) > 0;

  const doneBtn = page.getByRole("button", { name: /^done$/i }).first();
  if (await doneBtn.count()) {
    await doneBtn.click().catch(() => {});
    await page.waitForTimeout(1500);
    await shot(page, "done");
  }
  return success ? "swapped" : "error";
}

/** Best-effort "Verify domain" click for a freshly-added sub-domain (a nudge). */
async function tryVerifyDomain(
  page: Page,
  subdomain: string,
  shot: (p: Page, n: string) => Promise<void>,
): Promise<void> {
  try {
    // open the sub-domain's row/panel, then its Verify action
    const row = page.getByText(subdomain, { exact: true }).first();
    if (await row.count()) {
      await row.click().catch(() => {});
      await page.waitForTimeout(1500);
    }
    const verify = page.getByRole("button", { name: /verify( domain| my domain)?/i }).first();
    const verifyLink = page.getByText(/verify domain/i).first();
    if (await verify.count()) await verify.click().catch(() => {});
    else if (await verifyLink.count()) await verifyLink.click().catch(() => {});
    await page.waitForTimeout(3000);
    // a verification page may have its own confirm button
    const confirm = page.getByRole("button", { name: /^verify( my domain)?$/i }).first();
    if (await confirm.count()) await confirm.click().catch(() => {});
    await page.waitForTimeout(4000);
    await shot(page, "verify-attempt");
    // back to the manage page for the swap
    await page.goto("https://admin.google.com/ac/domains/manage", { waitUntil: "domcontentloaded" });
    await page.waitForTimeout(3500);
  } catch (e) {
    logger.debug({ err: (e as Error).message }, "verify-domain nudge failed (non-fatal)");
  }
}

function prepDirs(profileKey: string): { profileDir: string; shotDir: string } {
  const key = profileKey.replace(/[^a-zA-Z0-9._-]/g, "_");
  const profileDir = path.join(PROFILE_ROOT, key);
  const shotDir = path.join(SHOT_ROOT, `${key}-${Date.now()}`);
  fs.mkdirSync(profileDir, { recursive: true });
  fs.mkdirSync(shotDir, { recursive: true });
  return { profileDir, shotDir };
}

/**
 * Verify (best effort) + make `subdomain` the workspace PRIMARY, in ONE session.
 * Returns "waiting_verification" when the sub-domain isn't selectable yet.
 */
export async function verifyAndMakePrimary(
  opts: BrowserCreds & { subdomain: string },
): Promise<VerifySwapResult> {
  const { profileDir, shotDir } = prepDirs(opts.profileKey || opts.loginEmail);
  const shots: string[] = [];
  const shot = makeShotter(shotDir, shots);
  const log = logger.child({ svc: "verifyAndMakePrimary", subdomain: opts.subdomain });

  let ctx: BrowserContext | null = null;
  try {
    ctx = await launch(opts, profileDir);
    const page = ctx.pages()[0] || (await ctx.newPage());
    page.setDefaultTimeout(30000);

    if ((await signInAndOpenDomains(page, opts, shot)) === "blocked") {
      return { status: "blocked", message: `Sign-in blocked (${page.url()})`, shots, finalUrl: page.url() };
    }

    await tryVerifyDomain(page, opts.subdomain, shot);

    const r = await doChangePrimary(page, opts.subdomain, shot);
    if (r === "swapped") {
      log.info("sub-domain made primary");
      return { status: "swapped", message: `Primary changed to ${opts.subdomain}`, shots, finalUrl: page.url() };
    }
    if (r === "not_selectable") {
      log.info("sub-domain not verified/selectable yet — waiting");
      return {
        status: "waiting_verification",
        message: "Sub-domain not yet verified/selectable in the console",
        shots,
        finalUrl: page.url(),
      };
    }
    return { status: "error", message: "Could not confirm primary change", shots, finalUrl: page.url() };
  } catch (e) {
    const msg = (e as Error).message;
    log.error({ err: msg }, "verifyAndMakePrimary failed");
    return { status: "error", message: msg, shots };
  } finally {
    await ctx?.close().catch(() => {});
  }
}

/**
 * Core automation for an ALREADY-verified target. Callers should prefer
 * changePrimaryDomainForAdmin() / verifyAndMakePrimary().
 */
export async function changePrimaryDomain(opts: ChangePrimaryOptions): Promise<PrimaryDomainResult> {
  const { profileDir, shotDir } = prepDirs(opts.profileKey || opts.loginEmail);
  const shots: string[] = [];
  const shot = makeShotter(shotDir, shots);
  const log = logger.child({ svc: "changePrimaryDomain", domain: opts.newPrimaryDomain });

  let ctx: BrowserContext | null = null;
  try {
    ctx = await launch(opts, profileDir);
    const page = ctx.pages()[0] || (await ctx.newPage());
    page.setDefaultTimeout(30000);

    if ((await signInAndOpenDomains(page, opts, shot)) === "blocked") {
      return { ok: false, message: `Sign-in blocked (${page.url()})`, shots, finalUrl: page.url() };
    }

    const r = await doChangePrimary(page, opts.newPrimaryDomain, shot);
    if (r === "swapped") {
      return { ok: true, message: `Primary domain changed to ${opts.newPrimaryDomain}`, shots, finalUrl: page.url() };
    }
    log.warn({ shotDir, r }, "could not confirm success");
    return { ok: false, message: `Change not confirmed (${r})`, shots, finalUrl: page.url() };
  } catch (e) {
    const msg = (e as Error).message;
    log.error({ err: msg }, "change-primary-domain automation failed");
    return { ok: false, message: msg, shots };
  } finally {
    await ctx?.close().catch(() => {});
  }
}

function resolveCreds(admin: {
  id: string;
  impersonationEmail: string;
  consoleEmail: string | null;
  consolePassword: string | null;
  password: string | null;
  recoveryEmail: string | null;
}): { loginEmail: string; password: string } | null {
  const loginEmail = admin.consoleEmail || admin.impersonationEmail;
  const password = admin.consolePassword || admin.password;
  if (!loginEmail || !password) return null;
  return { loginEmail, password };
}

export async function changePrimaryDomainForAdmin(
  adminAccountId: string,
  newPrimaryDomain: string,
  proxy?: ProxyConfig | null,
): Promise<PrimaryDomainResult> {
  const admin = await prisma.adminAccount.findUnique({ where: { id: adminAccountId } });
  if (!admin) return { ok: false, message: `Admin ${adminAccountId} not found`, shots: [] };
  const creds = resolveCreds(admin);
  if (!creds) return { ok: false, message: "Missing console login credentials", shots: [] };

  return changePrimaryDomain({
    ...creds,
    recoveryEmail: admin.recoveryEmail,
    newPrimaryDomain,
    profileKey: admin.id,
    proxy,
  });
}

export async function verifyAndMakePrimaryForAdmin(
  adminAccountId: string,
  subdomain: string,
  proxy?: ProxyConfig | null,
): Promise<VerifySwapResult> {
  const admin = await prisma.adminAccount.findUnique({ where: { id: adminAccountId } });
  if (!admin) return { status: "error", message: `Admin ${adminAccountId} not found`, shots: [] };
  const creds = resolveCreds(admin);
  if (!creds) return { status: "error", message: "Missing console login credentials", shots: [] };

  return verifyAndMakePrimary({
    ...creds,
    recoveryEmail: admin.recoveryEmail,
    subdomain,
    profileKey: admin.id,
    proxy,
  });
}
