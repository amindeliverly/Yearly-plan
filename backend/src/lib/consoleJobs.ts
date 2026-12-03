import { randomUUID } from "node:crypto";
import type { NextFunction, Request, RequestHandler, Response } from "express";
import { ZodError } from "zod";
import { AppError } from "./errors.js";
import { logger } from "./logger.js";

// Some console calls can run for minutes: detect a domain across every pool, a CSV import
// of pools, an audit of one pool, an import of clients, Save live data, a bulk proxy add.
// Cloudflare's edge ends any request that has no answer after 100 seconds (HTTP 524), while
// the backend carries on. So the console asks for these calls to run as background jobs
// ("Prefer: respond-async", RFC 7240). The request answers 202 at once with a job id, the
// work goes on in this process, and the page asks GET /api/jobs/:id every few seconds. Once
// the job ends, that answer is exactly what the endpoint would have sent itself: the same
// status and body, or the same error. A caller that does not ask (a script, a test) still
// gets the answer in place, as before.
//
// Jobs live in this process's memory, since the backend runs as one process. A restart (a
// deploy does one) forgets them, and their pages are told to run the call again.

/** What a long handler answers: an HTTP status (200 when left out) and a JSON body. */
export interface HandlerReply {
  status?: number;
  body: unknown;
}

export type LongHandler = (req: Request) => Promise<HandlerReply>;

interface Job {
  id: string;
  kind: string;
  ownerId: string | undefined;
  startedAt: number;
  finishedAt?: number;
  failed?: boolean;
  reply?: HandlerReply;
  error?: unknown;
}

/** How long a finished job's answer is kept for its page to collect. */
export const KEEP_FINISHED_MS = 15 * 60_000;
/** Most jobs held at once, running or finished. */
const MAX_JOBS = 500;

const jobs = new Map<string, Job>();

/** Forget finished jobs older than KEEP_FINISHED_MS. */
export function sweepJobs(now = Date.now()): void {
  for (const [id, job] of jobs) {
    if (job.finishedAt !== undefined && now - job.finishedAt > KEEP_FINISHED_MS) jobs.delete(id);
  }
}

function wantsJob(req: Request): boolean {
  return /\brespond-async\b/i.test(req.get("prefer") ?? "");
}

/** False when MAX_JOBS jobs are all still running. */
function makeRoom(): boolean {
  sweepJobs();
  if (jobs.size < MAX_JOBS) return true;
  // A Map keeps insertion order, so this drops the oldest finished job.
  for (const [id, job] of jobs) {
    if (job.finishedAt !== undefined) {
      jobs.delete(id);
      return true;
    }
  }
  return false;
}

/**
 * Route handler for a call that can outlast Cloudflare's 100 seconds. It answers in place,
 * unless the request asks for a background job (Prefer: respond-async). The handler must
 * never answer 202 itself: the console reads a 202 from GET /api/jobs/:id as "still running".
 */
export function longRunning(kind: string, handler: LongHandler): RequestHandler {
  return (req: Request, res: Response, next: NextFunction) => {
    if (!wantsJob(req)) {
      Promise.resolve()
        .then(() => handler(req))
        .then((reply) => {
          res.status(reply.status ?? 200).json(reply.body);
        })
        .catch(next);
      return;
    }
    if (!makeRoom()) {
      res.status(503).json({
        error: "TOO_MANY_JOBS",
        message: "Too many background jobs are running on the server. Try again in a minute.",
      });
      return;
    }
    const job: Job = { id: randomUUID(), kind, ownerId: req.user?.sub, startedAt: Date.now() };
    jobs.set(job.id, job);
    Promise.resolve()
      .then(() => handler(req))
      .then(
        (reply) => {
          job.reply = reply;
        },
        (err: unknown) => {
          job.failed = true;
          job.error = err;
          // A refusal (AppError, bad input) is the endpoint's normal answer. Anything else is
          // logged now with the original call, since nobody may ever collect it.
          if (!(err instanceof AppError) && !(err instanceof ZodError)) {
            logger.error({ err, kind, jobId: job.id, url: req.originalUrl }, "background job failed");
          }
        },
      )
      .finally(() => {
        job.finishedAt = Date.now();
        logger.info(
          { kind, jobId: job.id, ms: job.finishedAt - job.startedAt, failed: job.failed === true },
          "background job finished",
        );
      });
    res
      .status(202)
      .location(`/api/jobs/${job.id}`)
      .json({ job: { id: job.id, kind, status: "running" } });
  };
}

/**
 * GET /api/jobs/:id: 202 while the job runs, then the endpoint's own answer. Only the staff
 * member who started a job can read it. The Job-Status header says which ("running" or
 * "done"), so the console never mistakes a job's own 502 or 504 for a proxy hiccup.
 */
export function jobStatusHandler(req: Request, res: Response, next: NextFunction): void {
  const job = jobs.get(req.params.id ?? "");
  if (!job || job.ownerId !== req.user?.sub) {
    res.status(404).json({
      error: "JOB_NOT_FOUND",
      message:
        "The server has no record of this job. It probably restarted while the job ran (a deploy does that). Run it again.",
    });
    return;
  }
  if (job.finishedAt === undefined) {
    res.setHeader("Job-Status", "running");
    res.status(202).json({
      job: { id: job.id, kind: job.kind, status: "running", elapsedMs: Date.now() - job.startedAt },
    });
    return;
  }
  res.setHeader("Job-Status", "done");
  if (job.failed) {
    next(job.error);
    return;
  }
  res.status(job.reply?.status ?? 200).json(job.reply?.body ?? null);
}

/** Paths of the job status endpoint, which the console polls every few seconds. */
export function isJobPoll(method: string, path: string): boolean {
  return method === "GET" && path.startsWith("/api/jobs/");
}

/** An order's progress (GET /api/orders/:id/progress), which its page polls every 3 seconds. */
export function isOrderProgressPoll(method: string, url: string): boolean {
  return method === "GET" && /^\/api\/orders\/[^/?#]+\/progress\/?(?:[?#].*)?$/.test(url);
}
