import type { Random, Timer } from "./ports.ts";

export interface SyncLoopOptions<R> {
  readonly engine: { sync(): Promise<R> };
  readonly timer: Timer;
  /** Jitter for the backoff, so many devices that went offline together do not retry together. */
  readonly random: Random;
  /** Wait between syncs while things work. Default 30 s. */
  readonly intervalMs?: number;
  /** Backoff cap after the first failure. Default 1 s. */
  readonly minBackoffMs?: number;
  /** Largest backoff cap. Default 5 min. */
  readonly maxBackoffMs?: number;
  readonly onSync?: (result: R) => void;
  /** Called after each failed sync, with the wait before the retry. */
  readonly onError?: (error: unknown, retryInMs: number) => void;
}

export interface SyncLoop {
  /** Sync as soon as possible: at once, or right after the sync in flight. */
  syncNow(): void;
  /** Wait for the sync in flight, then stop. Nothing runs afterwards. */
  stop(): Promise<void>;
}

/**
 * Sync now, then every `intervalMs`. After failures, wait with exponential backoff and
 * equal jitter: the cap doubles from `minBackoffMs` up to `maxBackoffMs`, and the wait is
 * between half the cap and the whole cap.
 */
export function startSyncLoop<R>(options: SyncLoopOptions<R>): SyncLoop {
  const intervalMs = options.intervalMs ?? 30_000;
  const minBackoffMs = options.minBackoffMs ?? 1_000;
  const maxBackoffMs = options.maxBackoffMs ?? 300_000;
  let failures = 0;
  let stopped = false;
  let again = false;
  let inFlight: Promise<void> | undefined;
  let cancel: (() => void) | undefined;
  /** The wait after the latest failure: the same value onError was told. */
  let retryInMs = 0;

  const schedule = (ms: number) => {
    cancel?.();
    cancel = options.timer.set(ms, run);
  };

  const backoff = () => {
    const cap = Math.min(maxBackoffMs, minBackoffMs * 2 ** Math.min(failures - 1, 52));
    return Math.round(cap / 2 + uniform(options.random) * (cap / 2));
  };

  const once = async () => {
    try {
      const result = await options.engine.sync();
      failures = 0;
      quietly(() => options.onSync?.(result));
    } catch (error) {
      failures += 1;
      retryInMs = backoff();
      quietly(() => options.onError?.(error, retryInMs));
    }
  };

  function run(): void {
    if (stopped) return;
    if (inFlight) {
      again = true;
      return;
    }
    cancel?.();
    cancel = undefined;
    inFlight = (async () => {
      do {
        again = false;
        await once();
      } while (again && !stopped);
      inFlight = undefined;
      if (!stopped) schedule(failures === 0 ? intervalMs : retryInMs);
    })();
  }

  run();
  return {
    syncNow: run,
    async stop() {
      stopped = true;
      cancel?.();
      cancel = undefined;
      await inFlight;
    },
  };
}

/** A number in [0, 1] from four random bytes. */
function uniform(random: Random): number {
  const bytes = random.bytes(4);
  const value = ((bytes[0]! << 24) | (bytes[1]! << 16) | (bytes[2]! << 8) | bytes[3]!) >>> 0;
  return value / 0xffffffff;
}

function quietly(fn: () => void): void {
  try {
    fn();
  } catch {
    // An application callback threw; the loop keeps running.
  }
}
