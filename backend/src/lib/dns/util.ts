import { withRedisLock } from "../redisLock.js";
import { DnsProviderError } from "./types.js";

/** Lower case, no trailing dot, trimmed. */
export function normName(name: string): string {
  return name.trim().toLowerCase().replace(/\.$/, "");
}

/** "a.b.example.com" → ["a.b.example.com", "b.example.com", "example.com"] (never a bare TLD). */
export function zoneCandidates(domain: string): string[] {
  const labels = normName(domain).split(".");
  const out: string[] = [];
  for (let i = 0; i <= labels.length - 2; i++) out.push(labels.slice(i).join("."));
  return out;
}

/** Full name → the host part relative to `zone`: "@" for the apex, "_dmarc" for "_dmarc.example.com". */
export function relativeName(full: string, zone: string): string {
  const f = normName(full);
  const z = normName(zone);
  if (f === z) return "@";
  if (!f.endsWith(`.${z}`)) throw new DnsProviderError(`${full} is not inside the zone ${zone}`, "invalid");
  return f.slice(0, -(z.length + 1));
}

/** Host part (""/"@" = apex) → full name. */
export function fullName(host: string | null | undefined, zone: string): string {
  const h = normName(host ?? "");
  const z = normName(zone);
  if (!h || h === "@") return z;
  if (h === z || h.endsWith(`.${z}`)) return h;
  return `${h}.${z}`;
}

/** TXT values come back quoted from some APIs; long ones as several quoted chunks. */
export function unquoteTxt(v: string): string {
  const t = v.trim();
  if (!t.startsWith('"')) return t;
  const parts = t.match(/"((?:[^"\\]|\\.)*)"/g);
  if (!parts) return t;
  return parts.map((p) => p.slice(1, -1).replace(/\\"/g, '"')).join("");
}

export interface HttpOptions {
  method?: string;
  headers?: Record<string, string>;
  /** JSON body (sent with content-type application/json) */
  json?: unknown;
  /** raw body (form or XML) */
  body?: string;
  timeoutMs?: number;
}

export interface HttpResult<T = unknown> {
  status: number;
  /** parsed JSON when the response is JSON, else the text */
  data: T;
  text: string;
}

/**
 * fetch with a timeout. Network failures become DnsProviderError "unavailable";
 * HTTP statuses are returned, not thrown (each adapter maps its API's errors), except
 * that the response is always read fully.
 */
export async function http<T = unknown>(url: string, opts: HttpOptions = {}): Promise<HttpResult<T>> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), opts.timeoutMs ?? 20_000);
  try {
    const headers: Record<string, string> = { Accept: "application/json", ...(opts.headers ?? {}) };
    let body: string | undefined = opts.body;
    if (opts.json !== undefined) {
      headers["Content-Type"] = "application/json";
      body = JSON.stringify(opts.json);
    }
    const res = await fetch(url, { method: opts.method ?? "GET", headers, body, signal: ctrl.signal });
    const text = await res.text();
    let data: unknown = text;
    if (text && /json/i.test(res.headers.get("content-type") ?? "")) {
      try {
        data = JSON.parse(text);
      } catch {
        data = text;
      }
    } else if (text && (text.startsWith("{") || text.startsWith("["))) {
      try {
        data = JSON.parse(text);
      } catch {
        data = text;
      }
    }
    return { status: res.status, data: data as T, text };
  } catch (e) {
    const msg = (e as Error).name === "AbortError" ? "timed out" : ((e as Error).message ?? String(e));
    throw new DnsProviderError(`could not reach ${new URL(url).host}: ${msg}`, "unavailable");
  } finally {
    clearTimeout(timer);
  }
}

/** Map an HTTP status to an error kind (adapters may refine it). */
export function kindForStatus(status: number): DnsProviderError["kind"] {
  if (status === 401 || status === 403) return "auth";
  if (status === 404) return "not_found";
  if (status === 409) return "duplicate";
  if (status === 429) return "rate_limited";
  if (status === 400 || status === 422) return "invalid";
  if (status >= 500) return "unavailable";
  return "other";
}

/**
 * Run `fn` holding a Redis lock (shared by the API and workers): for providers whose
 * writes replace a whole record set or zone (one change at a time per domain), or that
 * allow one request in flight per key. Throws "rate_limited" when the lock stays busy.
 */
export async function withDnsLock<T>(key: string, fn: () => Promise<T>, waitMs = 60_000): Promise<T> {
  const r = await withRedisLock(`dns:${key}`, fn, { waitMs, leaseMs: 30_000, maxHoldMs: 5 * 60_000 });
  if (!r.acquired) throw new DnsProviderError("another DNS change for this account is still running; try again shortly", "rate_limited");
  return r.value;
}

/** Last 4 characters of a secret, for hints. */
export function tail4(secret: string | undefined): string {
  const s = (secret ?? "").trim();
  return s.length >= 8 ? `…${s.slice(-4)}` : "…";
}
