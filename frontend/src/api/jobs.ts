import { api } from "./client";

// Long console calls (detect a domain, CSV import, audit, import clients, Save live data,
// bulk proxies) run as background jobs on the server; see backend/src/lib/consoleJobs.ts.
// The call starts the job, the server answers 202 at once, and this asks how it is going
// every few seconds. So no single request comes near Cloudflare's 100-second limit.

/** How long a page waits for a job before it gives up. The job itself keeps running. */
const JOB_WAIT_MS = 20 * 60_000;
/** Polls that may fail in a row (a network blip, the backend restarting) before giving up. */
const MAX_POLL_FAILURES = 5;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * No answer at all, or a proxy's "try again" status: the next poll may well work. An answer
 * marked Job-Status: done is the job's own result (a job can end in a 502 from Google), so
 * it is final.
 */
function isPassingPollError(err: unknown): boolean {
  const res = (err as { response?: { status?: number; headers?: Record<string, unknown> } } | null)?.response;
  if (res === undefined) return true;
  if (res.headers?.["job-status"] === "done") return false;
  const status = res.status;
  return status === 429 || status === 502 || status === 503 || status === 504 || status === 524;
}

/**
 * POST a long call as a background job and wait for its result. Resolves to what the
 * endpoint answers (its JSON body) and rejects with the same error it would have given.
 * Waiting longer than JOB_WAIT_MS rejects with an ECONNABORTED error, which the pages
 * already read as "no answer in time; it may still be running".
 */
export async function postAsJob<T>(url: string, body?: unknown): Promise<T> {
  const started = await api.post(url, body, { headers: { Prefer: "respond-async" } });
  const jobId: unknown = started.status === 202 ? started.data?.job?.id : undefined;
  // A server without background jobs answers in place.
  if (typeof jobId !== "string") return started.data as T;

  const deadline = Date.now() + JOB_WAIT_MS;
  let wait = 1000;
  let failures = 0;
  for (;;) {
    await sleep(wait);
    wait = Math.min(wait + 500, 3000);
    try {
      const res = await api.get(`/api/jobs/${encodeURIComponent(jobId)}`);
      failures = 0;
      if (res.status !== 202) return res.data as T;
    } catch (err) {
      failures += 1;
      if (!isPassingPollError(err) || failures >= MAX_POLL_FAILURES) throw err;
    }
    if (Date.now() > deadline) {
      throw Object.assign(new Error("The server is still working on it."), { code: "ECONNABORTED" });
    }
  }
}
