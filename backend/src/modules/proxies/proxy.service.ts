import { prisma } from "../../lib/database.js";
import { AppError, NotFoundError } from "../../lib/errors.js";
import { logger } from "../../lib/logger.js";
import type { ProxyConfig } from "../admins/primaryDomainAutomation.service.js";

// ─────────────────────────────────────────────────────────────────────────────
// Proxies — egress IPs for the browser automation. Google blocks automated
// sign-in from datacenter IPs, so each pool routes its browser through a
// residential/mobile proxy (sticky per pool via AdminAccount.proxyId).
// ─────────────────────────────────────────────────────────────────────────────

type ProxyRow = NonNullable<Awaited<ReturnType<typeof prisma.proxy.findUnique>>>;

export function toProxyConfig(p: ProxyRow): ProxyConfig {
  const proto = /^socks/i.test(p.protocol) ? p.protocol.toLowerCase() : "http";
  return {
    server: `${proto}://${p.host}:${p.port}`,
    username: p.username ?? undefined,
    password: p.password ?? undefined,
  };
}

export interface ProxyInput {
  label: string;
  protocol?: string;
  host: string;
  port: number;
  username?: string | null;
  password?: string | null;
  active?: boolean;
}

/**
 * Chrome (Playwright) cannot authenticate to a SOCKS5 proxy, so a socks5 proxy with
 * a username or password would break every browser step on the pools pinned to it.
 */
function assertUsableByBrowser(input: Pick<ProxyInput, "protocol" | "username" | "password">) {
  if (/^socks/i.test(input.protocol ?? "") && (input.username || input.password)) {
    throw new AppError(
      400,
      "PROXY_UNSUPPORTED",
      "The browser can't log in to a SOCKS5 proxy with a username/password. Use the provider's HTTP endpoint instead.",
    );
  }
}

export async function createProxy(input: ProxyInput) {
  assertUsableByBrowser(input);
  return prisma.proxy.create({
    data: {
      label: input.label,
      protocol: input.protocol || "http",
      host: input.host,
      port: input.port,
      username: input.username || null,
      password: input.password || null,
      active: input.active ?? true,
    },
  });
}

/**
 * Parse one pasted proxy line. Accepted forms:
 *   host:port
 *   host:port:user:pass
 *   protocol://host:port
 *   protocol://user:pass@host:port
 */
export function parseProxyLine(line: string): ProxyInput {
  const s = line.trim();
  const url = /^(https?|socks5):\/\/(?:([^:@/\s]+):([^@/\s]*)@)?([^:/\s]+):(\d{1,5})\/?$/i.exec(s);
  if (url) {
    return {
      label: url[4]!,
      protocol: url[1]!.toLowerCase(),
      host: url[4]!,
      port: Number(url[5]),
      username: url[2] ? decodeURIComponent(url[2]) : null,
      password: url[3] ? decodeURIComponent(url[3]) : null,
    };
  }
  const parts = s.split(":");
  if ((parts.length === 2 || parts.length === 4) && /^\d{1,5}$/.test(parts[1]!)) {
    return {
      label: parts[0]!,
      protocol: "http",
      host: parts[0]!,
      port: Number(parts[1]),
      username: parts[2] ?? null,
      password: parts[3] ?? null,
    };
  }
  throw new Error("use host:port, host:port:user:pass or protocol://user:pass@host:port");
}

/**
 * Add many proxies from pasted text, one per line. Blank lines and lines starting
 * with # are ignored. A proxy already registered (same host, port and user) is skipped.
 */
export async function createProxiesBulk(text: string) {
  const items: Array<{ line: number; status: "created" | "skipped" | "failed"; label?: string; message?: string }> = [];
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]!.trim();
    if (!raw || raw.startsWith("#")) continue;
    try {
      const p = parseProxyLine(raw);
      if (p.port < 1 || p.port > 65535) throw new Error("port must be 1-65535");
      assertUsableByBrowser(p);
      // Providers often put the sticky-session id in the password, so lines that
      // differ only there are different proxies (different exit IPs).
      const dup = await prisma.proxy.findFirst({
        where: { host: p.host, port: p.port, username: p.username ?? null, password: p.password ?? null },
        select: { id: true },
      });
      if (dup) {
        items.push({ line: i + 1, status: "skipped", label: `${p.host}:${p.port}`, message: "already added" });
        continue;
      }
      // Same host:port can be many sticky sessions, so number the label by line.
      const created = await createProxy({ ...p, label: `${p.host}:${p.port} #${i + 1}` });
      items.push({ line: i + 1, status: "created", label: created.label });
    } catch (e) {
      items.push({ line: i + 1, status: "failed", message: (e as Error).message });
    }
  }
  return {
    created: items.filter((x) => x.status === "created").length,
    skipped: items.filter((x) => x.status === "skipped").length,
    failed: items.filter((x) => x.status === "failed").length,
    items,
  };
}

export async function updateProxy(id: string, input: Partial<ProxyInput>) {
  const data: Record<string, unknown> = {};
  if (input.label !== undefined) data.label = input.label;
  if (input.protocol !== undefined) data.protocol = input.protocol || "http";
  if (input.host !== undefined) data.host = input.host;
  if (input.port !== undefined) data.port = input.port;
  if (input.username !== undefined) data.username = input.username || null;
  // password: only overwrite on a non-empty value (blank keeps existing)
  if (input.password !== undefined && input.password !== "") data.password = input.password;
  if (input.active !== undefined) data.active = input.active;
  try {
    return await prisma.proxy.update({ where: { id }, data });
  } catch {
    throw new NotFoundError("Proxy");
  }
}

export async function deleteProxy(id: string) {
  try {
    return await prisma.proxy.delete({ where: { id } });
  } catch {
    throw new NotFoundError("Proxy");
  }
}

/** List proxies with the pool count, password redacted to a boolean. */
export async function listProxies() {
  const rows = await prisma.proxy.findMany({
    orderBy: { createdAt: "asc" },
    include: { _count: { select: { admins: true } } },
  });
  return rows.map(({ password, _count, ...r }) => ({
    ...r,
    hasPassword: Boolean(password),
    pools: _count.admins,
  }));
}

async function stampUsed(id: string) {
  await prisma.proxy.update({ where: { id }, data: { lastUsedAt: new Date() } }).catch(() => {});
}

/**
 * The proxy a pool should use for its browser automation. Sticky: a pool keeps
 * its assigned proxy (stable IP → Google session persists). Unassigned pools get
 * the least-recently-used active proxy, which is then pinned to the pool.
 */
export async function pickProxyForAdmin(adminAccountId: string): Promise<ProxyConfig | null> {
  const admin = await prisma.adminAccount.findUnique({
    where: { id: adminAccountId },
    include: { proxy: true },
  });
  if (admin?.proxy && admin.proxy.active) {
    await stampUsed(admin.proxy.id);
    return toProxyConfig(admin.proxy);
  }
  const p = await prisma.proxy.findFirst({
    where: { active: true },
    orderBy: [{ lastUsedAt: { sort: "asc", nulls: "first" } }, { createdAt: "asc" }],
  });
  if (!p) return null;
  await prisma.adminAccount.update({ where: { id: adminAccountId }, data: { proxyId: p.id } });
  await stampUsed(p.id);
  logger.info({ adminAccountId, proxy: p.label }, "pinned proxy to pool");
  return toProxyConfig(p);
}

/** Verify a proxy works by fetching the egress IP through it (headless Chrome). */
export async function testProxy(id: string): Promise<{ ok: boolean; egressIp?: string; error?: string }> {
  const p = await prisma.proxy.findUnique({ where: { id } });
  if (!p) throw new NotFoundError("Proxy");
  const { chromium } = await import("playwright");
  let browser: Awaited<ReturnType<typeof chromium.launch>> | null = null;
  try {
    browser = await chromium.launch({
      headless: true,
      channel: "chrome",
      proxy: toProxyConfig(p),
      args: ["--no-sandbox", "--disable-setuid-sandbox", "--disable-dev-shm-usage"],
    });
    const page = await browser.newPage();
    await page.goto("https://api.ipify.org?format=json", { timeout: 30000, waitUntil: "domcontentloaded" });
    const body = await page.evaluate(() => (globalThis as any).document.body.innerText as string);
    const ip = JSON.parse(body).ip as string;
    await prisma.proxy.update({ where: { id }, data: { status: "ok", egressIp: ip, lastError: null } });
    return { ok: true, egressIp: ip };
  } catch (e) {
    const msg = (e as Error).message.slice(0, 300);
    await prisma.proxy.update({ where: { id }, data: { status: "failed", lastError: msg } });
    return { ok: false, error: msg };
  } finally {
    await browser?.close().catch(() => {});
  }
}
