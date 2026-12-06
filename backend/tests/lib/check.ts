// Tiny test helpers shared by backend/tests/**/*.test.ts (run with tsx, CommonJS:
// wrap each test in an async main() — no top-level await).
let passed = 0;
const failures: string[] = [];

export function section(title: string): void {
  console.log(`\n== ${title}`);
}

export function check(name: string, ok: unknown, detail?: unknown): void {
  if (ok) {
    passed++;
    console.log(`PASS  ${name}`);
  } else {
    failures.push(name);
    let d = "";
    try {
      d = detail === undefined ? "" : `  -> ${JSON.stringify(detail).slice(0, 600)}`;
    } catch {
      d = "  -> (unprintable detail)";
    }
    console.log(`FAIL  ${name}${d}`);
  }
}

export async function throwsAsync(fn: () => Promise<unknown>): Promise<Error | null> {
  try {
    await fn();
    return null;
  } catch (e) {
    return e as Error;
  }
}

/** Print the verdict line run-all.sh reads, and set the exit code. */
export function summary(): void {
  if (failures.length === 0) {
    console.log(`\nALL PASSED (${passed} passed)`);
  } else {
    console.log(`\n${failures.length} FAILED (${passed} passed)`);
    for (const f of failures) console.log(`  - ${f}`);
    process.exitCode = 1;
  }
}

/**
 * Replace global fetch for the duration of a test: `handler` answers requests whose
 * URL starts with one of `hosts`; anything else throws (tests never reach the network).
 */
export type FakeHandler = (req: { method: string; url: URL; headers: Headers; body: string }) => Promise<Response> | Response;

export function installFakeFetch(handler: FakeHandler): () => void {
  const real = globalThis.fetch;
  // `RequestInfo` is a DOM type the backend's ES2022 lib lacks; Node's own globals cover these
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const headers = new Headers(init?.headers ?? {});
    const body = typeof init?.body === "string" ? init.body : init?.body ? String(init.body) : "";
    return handler({ method: (init?.method ?? "GET").toUpperCase(), url, headers, body });
  }) as typeof fetch;
  return () => {
    globalThis.fetch = real;
  };
}

export function json(status: number, data: unknown): Response {
  return new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
}
