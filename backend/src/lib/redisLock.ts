import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { redis } from "./redis.js";
import { logger } from "./logger.js";

// ─────────────────────────────────────────────────────────────────────────────
// A lock shared by the API and the workers, kept in Redis so it holds no database
// connection while its holder talks to Google. The holder renews a short lease while
// it works and deletes the key when it is done; a holder that dies frees the lock
// when its lease runs out.
//
// A lease can also be lost while its holder still works: Redis restarts without the
// key, Redis is unreachable for longer than the lease, or the holder passes maxHoldMs.
// Another process may then take the lock. So the holder gets a Lease: before an
// irreversible step it calls lease.assertHeld() (or assertLockHeld(key) anywhere below
// it: the lease travels with the async call), which throws LockLostError unless the
// key still holds this holder's token.
// ─────────────────────────────────────────────────────────────────────────────

const RELEASE = `if redis.call("get", KEYS[1]) == ARGV[1] then return redis.call("del", KEYS[1]) else return 0 end`;
const RENEW = `if redis.call("get", KEYS[1]) == ARGV[1] then return redis.call("pexpire", KEYS[1], ARGV[2]) else return 0 end`;

export interface LockOptions {
  /** how long to keep trying while another holder has the lock (0 = give up at once) */
  waitMs?: number;
  /** lease length, renewed while `fn` runs */
  leaseMs?: number;
  /** stop renewing after this long, so a hung holder can't block the key for ever */
  maxHoldMs?: number;
}

export type LockResult<T> = { acquired: true; value: T } | { acquired: false };

/** Thrown by assertHeld when the holder no longer holds its lock: it must stop. */
export class LockLostError extends Error {
  constructor(readonly key: string) {
    super(`The lock ${key} was lost while its holder was still working (another job may hold it now); stopped before the next change.`);
    this.name = "LockLostError";
  }
}

/** What the holder of a lock gets: a way to check it still holds it. */
export interface Lease {
  key: string;
  /** aborted once the lease is known to be lost (a renewal found another token, or maxHoldMs passed) */
  signal: AbortSignal;
  /** true while the key still holds this holder's token (asks Redis; false when it can't tell) */
  stillHeld(): Promise<boolean>;
  /** throws LockLostError unless stillHeld() */
  assertHeld(): Promise<void>;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** The leases held by the current async call, by key. */
const held = new AsyncLocalStorage<ReadonlyMap<string, Lease>>();

/** The lease the current async call holds on `key`, or undefined when it holds none. */
export function currentLease(key: string): Lease | undefined {
  return held.getStore()?.get(key);
}

/**
 * Throws LockLostError when the current async call holds `key` and has lost it since.
 * Outside a holder of `key` it does nothing.
 */
export async function assertLockHeld(key: string): Promise<void> {
  await currentLease(key)?.assertHeld();
}

/**
 * Whether any holder keeps `key` right now: one look, for a status page (it takes and
 * changes nothing). null when Redis does not answer within `timeoutMs` (the client waits
 * for ever while Redis is away): can't tell.
 */
export async function lockHeldNow(key: string, timeoutMs = 500): Promise<boolean | null> {
  // an answer that comes after the timeout is dropped, an error read as "can't tell"
  const read = redis.exists(key).then(
    (n) => n > 0,
    () => null,
  );
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), timeoutMs);
  });
  try {
    return await Promise.race([read, late]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Run `fn` holding `key`, or return { acquired: false } when another holder keeps it
 * past waitMs. `fn` gets the Lease; an error it throws (LockLostError included) is
 * passed on after the lock is released.
 */
export async function withRedisLock<T>(
  key: string,
  fn: (lease: Lease) => Promise<T>,
  opts: LockOptions = {},
): Promise<LockResult<T>> {
  const leaseMs = opts.leaseMs ?? 60_000;
  const maxHoldMs = opts.maxHoldMs ?? 30 * 60_000;
  const token = randomUUID();
  const deadline = Date.now() + Math.max(0, opts.waitMs ?? 0);

  for (;;) {
    const got = await redis.set(key, token, "PX", leaseMs, "NX");
    if (got === "OK") break;
    const left = deadline - Date.now();
    if (left <= 0) return { acquired: false };
    await sleep(Math.min(250, left));
  }

  const lost = new AbortController();
  const lease: Lease = {
    key,
    signal: lost.signal,
    async stillHeld() {
      if (lost.signal.aborted) return false;
      try {
        if ((await redis.get(key)) === token) return true;
      } catch (err) {
        // can't tell: an irreversible step must not go ahead on a guess
        logger.warn({ err, key }, "lock check failed; treated as lost");
        return false;
      }
      lost.abort(new LockLostError(key));
      logger.warn({ key }, "lock lease lost while its holder was still working; the holder stops");
      return false;
    },
    async assertHeld() {
      if (!(await lease.stillHeld())) throw new LockLostError(key);
    },
  };

  const started = Date.now();
  const timer = setInterval(() => {
    if (Date.now() - started > maxHoldMs) {
      clearInterval(timer);
      logger.error({ key, heldMs: Date.now() - started }, "lock held too long; no longer renewed");
      lost.abort(new LockLostError(key));
      return;
    }
    redis
      .eval(RENEW, 1, key, token, String(leaseMs))
      .then((r) => {
        if (r !== 1 && !lost.signal.aborted) {
          logger.warn({ key }, "lock lease lost while its holder was still working");
          lost.abort(new LockLostError(key));
        }
      })
      .catch((err) => logger.warn({ err, key }, "lock lease renewal failed"));
  }, Math.max(200, Math.floor(leaseMs / 3)));
  timer.unref();

  try {
    const outer = held.getStore();
    const mine = new Map(outer ?? []);
    mine.set(key, lease);
    return { acquired: true, value: await held.run(mine, () => fn(lease)) };
  } finally {
    clearInterval(timer);
    await redis.eval(RELEASE, 1, key, token).catch((err) => logger.warn({ err, key }, "lock release failed"));
  }
}
