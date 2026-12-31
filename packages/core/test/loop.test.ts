import { describe, expect, it } from "vitest";
import { DeaddropError, startSyncLoop, type Random, type Timer } from "@deaddrop-sync/core";

/** A timer the test advances by hand. */
function manualTimer() {
  let pending: { at: number; fn: () => void } | undefined;
  let now = 0;
  const timer: Timer = {
    set(ms, fn) {
      const entry = { at: now + ms, fn };
      pending = entry;
      return () => { if (pending === entry) pending = undefined; };
    },
  };
  return {
    timer,
    /** Milliseconds until the scheduled sync, or undefined if none is scheduled. */
    next: () => (pending ? pending.at - now : undefined),
    async fire() {
      const entry = pending!;
      pending = undefined;
      now = entry.at;
      entry.fn();
      await settle();
    },
  };
}
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
/** Random bytes that are always the same value, so jitter is predictable. */
const fixed = (byte: number): Random => ({ bytes: (length) => new Uint8Array(length).fill(byte) });

function scriptedEngine(outcomes: ("ok" | Error)[]) {
  let calls = 0;
  let release: (() => void) | undefined;
  return {
    get calls() { return calls; },
    hold() { return new Promise<void>((resolve) => { release = resolve; }); },
    releaseHeld() { release?.(); release = undefined; },
    engine: {
      async sync() {
        calls += 1;
        const outcome = outcomes.shift() ?? "ok";
        if (outcome instanceof Error) throw outcome;
        return { pull: { applied: 0, unreadable: 0, tooNew: 0, rejected: 0, vanished: 0 }, flush: { cells: 0 } };
      },
    },
  };
}

describe("startSyncLoop", () => {
  it("syncs at once, then every interval", async () => {
    const clock = manualTimer();
    const scripted = scriptedEngine([]);
    const loop = startSyncLoop({ engine: scripted.engine, timer: clock.timer, random: fixed(0), intervalMs: 30_000 });
    await settle();
    expect(scripted.calls).toBe(1);
    expect(clock.next()).toBe(30_000);
    await clock.fire();
    expect(scripted.calls).toBe(2);
    await loop.stop();
  });

  it("backs off exponentially with jitter after failures, up to a cap, and resets after a success", async () => {
    const clock = manualTimer();
    const down = new DeaddropError("DEADDROP_UNREACHABLE", "offline");
    const scripted = scriptedEngine([down, down, down, down, down, "ok"]);
    const errors: [string, number][] = [];
    const loop = startSyncLoop({
      engine: scripted.engine, timer: clock.timer, random: fixed(255), intervalMs: 30_000,
      minBackoffMs: 1_000, maxBackoffMs: 10_000,
      onError: (error, retryInMs) => errors.push([(error as DeaddropError).code, retryInMs]),
    });
    await settle();
    // With the jitter at its top, each wait is the whole cap: 1 s, 2 s, 4 s, 8 s, then 10 s.
    const waits: number[] = [];
    for (let attempt = 0; attempt < 5; attempt += 1) {
      waits.push(clock.next()!);
      await clock.fire();
    }
    expect(waits).toEqual([1_000, 2_000, 4_000, 8_000, 10_000]);
    expect(errors.map(([code]) => code)).toEqual(Array(5).fill("DEADDROP_UNREACHABLE"));
    expect(clock.next()).toBe(30_000);
    await loop.stop();
  });

  it("waits at least half the cap, so jitter never retries in a tight loop", async () => {
    const clock = manualTimer();
    const scripted = scriptedEngine([new Error("boom"), new Error("boom")]);
    const loop = startSyncLoop({ engine: scripted.engine, timer: clock.timer, random: fixed(0), minBackoffMs: 1_000, maxBackoffMs: 10_000 });
    await settle();
    expect(clock.next()).toBe(500);
    await clock.fire();
    expect(clock.next()).toBe(1_000);
    await loop.stop();
  });

  it("syncNow runs at once, even while backing off, and runs again after a sync in flight", async () => {
    const clock = manualTimer();
    const scripted = scriptedEngine([new DeaddropError("DEADDROP_UNREACHABLE", "x")]);
    const loop = startSyncLoop({ engine: scripted.engine, timer: clock.timer, random: fixed(0), intervalMs: 30_000 });
    await settle();
    expect(scripted.calls).toBe(1);
    loop.syncNow();
    await settle();
    expect(scripted.calls).toBe(2);
    expect(clock.next()).toBe(30_000);

    // Two requests during one sync coalesce into one more sync.
    const slow = { async sync() { await held; return scripted.engine.sync(); } };
    const held = scripted.hold();
    const second = startSyncLoop({ engine: slow, timer: manualTimer().timer, random: fixed(0) });
    second.syncNow();
    second.syncNow();
    scripted.releaseHeld();
    await settle();
    await settle();
    expect(scripted.calls).toBe(4);
    await Promise.all([loop.stop(), second.stop()]);
  });

  it("stop waits for the sync in flight and schedules nothing more", async () => {
    const clock = manualTimer();
    const scripted = scriptedEngine([]);
    let finished = false;
    const held = scripted.hold();
    const engine = { async sync() { await held; finished = true; return scripted.engine.sync(); } };
    const loop = startSyncLoop({ engine, timer: clock.timer, random: fixed(0) });
    const stopped = loop.stop();
    scripted.releaseHeld();
    await stopped;
    expect(finished).toBe(true);
    expect(clock.next()).toBeUndefined();
    loop.syncNow();
    await settle();
    expect(scripted.calls).toBe(1);
  });

  it("reports results, and never lets an error escape, even from its own callbacks", async () => {
    const clock = manualTimer();
    const results: unknown[] = [];
    const scripted = scriptedEngine(["ok", new Error("down")]);
    const loop = startSyncLoop({
      engine: scripted.engine, timer: clock.timer, random: fixed(0),
      onSync: (result) => { results.push(result); throw new Error("app bug"); },
      onError: () => { throw new Error("another app bug"); },
    });
    await settle();
    await clock.fire();
    expect(results).toHaveLength(1);
    expect(clock.next()).toBeGreaterThan(0);
    await loop.stop();
  });

  /** A storage watch the test triggers by hand. */
  function manualWatch() {
    let listener: (() => void) | undefined;
    return { watch: (onChange: () => void) => { listener = onChange; return () => { listener = undefined; }; }, change: () => listener?.(), active: () => listener !== undefined };
  }

  it("syncs as soon as the storage reports a change, and stops watching when stopped", async () => {
    const clock = manualTimer();
    const scripted = scriptedEngine([]);
    const storage = manualWatch();
    const loop = startSyncLoop({ engine: scripted.engine, timer: clock.timer, random: fixed(0), watch: storage.watch });
    await settle();
    storage.change();
    await settle();
    expect(scripted.calls).toBe(2);
    expect(clock.next()).toBe(30_000);
    await loop.stop();
    expect(storage.active()).toBe(false);
  });

  it("folds changes reported during a sync into one more sync", async () => {
    const clock = manualTimer();
    const storage = manualWatch();
    let calls = 0;
    const engine = { async sync() { calls += 1; if (calls === 1) for (let index = 0; index < 5; index += 1) storage.change(); } };
    const loop = startSyncLoop({ engine, timer: clock.timer, random: fixed(0), watch: storage.watch });
    await settle();
    expect(calls).toBe(2);
    await loop.stop();
  });

  it("keeps to the backoff when a failing sync's own writes are reported as changes", async () => {
    const clock = manualTimer();
    const storage = manualWatch();
    let calls = 0;
    const engine = { async sync() { calls += 1; storage.change(); throw new DeaddropError("DEADDROP_STORAGE", "wrote, then failed"); } };
    const loop = startSyncLoop({ engine, timer: clock.timer, random: fixed(255), minBackoffMs: 1_000, watch: storage.watch });
    await settle();
    storage.change();
    await settle();
    expect(calls).toBe(1);
    expect(clock.next()).toBe(1_000);
    loop.syncNow();
    await settle();
    expect(calls).toBe(2);
    await loop.stop();
  });
});
