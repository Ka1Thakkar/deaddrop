import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { lww, openSync, type BlobStore, type SyncOptions } from "@byob-sync/core";
import { nodeSqliteDriver } from "@byob-sync/driver-node-sqlite";
import { Prng } from "@byob-sync/sim";

const schema = { notes: { pk: "id", columns: { body: lww() } } };

/** A store where every request takes a few milliseconds, recording calls and peak concurrency. */
function slowStore() {
  const files = new Map<string, Uint8Array>();
  const calls = { list: 0, get: 0, delete: 0 };
  let inFlight = 0;
  let peak = 0;
  const slow = async <T>(fn: () => T): Promise<T> => {
    inFlight += 1;
    peak = Math.max(peak, inFlight);
    await new Promise((resolve) => setTimeout(resolve, 2));
    inFlight -= 1;
    return fn();
  };
  const store: BlobStore = {
    put: (key, bytes) => slow(() => { files.set(key, bytes); }),
    get: (key) => { calls.get += 1; return slow(() => files.get(key)); },
    list: (prefix) => { calls.list += 1; return slow(() => [...files.keys()].filter((key) => key.startsWith(prefix))); },
    delete: (key) => { calls.delete += 1; return slow(() => { files.delete(key); }); },
  };
  return { store, files, calls, peak: () => peak, resetPeak: () => { peak = 0; } };
}

let seed = 1;
async function device(store: BlobStore, options: Partial<SyncOptions> = {}) {
  const database = new DatabaseSync(":memory:");
  database.exec("CREATE TABLE notes (id TEXT PRIMARY KEY, body TEXT)");
  const engine = await openSync({ db: nodeSqliteDriver(database), store, schema, dataset: "rt", random: new Prng(seed++), ...options });
  const bodies = () => database.prepare("SELECT id, body FROM notes ORDER BY id").all().map((row) => `${row["id"]}=${row["body"]}`);
  return { database, engine, bodies };
}

describe("storage round trips", () => {
  it("a pull keeps several reads in flight, at most eight, and still converges", async () => {
    const slow = slowStore();
    const a = await device(slow.store);
    for (let n = 0; n < 30; n += 1) {
      a.database.exec(`INSERT OR REPLACE INTO notes VALUES ('n${n % 7}', 'v${n}')`);
      await a.engine.flush();
    }
    slow.resetPeak();
    const b = await device(slow.store);
    expect((await b.engine.pull()).applied).toBe(30);
    expect(slow.peak()).toBeGreaterThan(1);
    expect(slow.peak()).toBeLessThanOrEqual(8);
    expect(b.bodies()).toEqual(a.bodies());
  });

  it("an idle sync lists storage once", async () => {
    const slow = slowStore();
    const a = await device(slow.store);
    a.database.exec("INSERT INTO notes VALUES ('x', '1')");
    await a.engine.sync();
    slow.calls.list = 0;
    await a.engine.sync();
    expect(slow.calls.list).toBe(1);
  });

  it("compaction deletes several files at once", async () => {
    const slow = slowStore();
    const a = await device(slow.store, { checkpointEvery: 20, compactAfterMs: 0, clock: { now: () => 1 } });
    for (let n = 0; n < 20; n += 1) {
      a.database.exec(`INSERT OR REPLACE INTO notes VALUES ('n${n}', 'v')`);
      // The 20th flush writes the checkpoint and, with no grace period, compacts.
      if (n === 19) slow.resetPeak();
      await a.engine.flush();
    }
    expect(slow.calls.delete).toBe(20);
    expect(slow.peak()).toBeGreaterThan(1);
  });
});
