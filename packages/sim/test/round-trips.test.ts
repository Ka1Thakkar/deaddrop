import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { DeaddropError, lww, openSync, type BlobStore, type SyncOptions } from "@deaddrop-sync/core";
import { nodeSqliteDriver } from "@deaddrop-sync/driver-node-sqlite";
import { Prng } from "@deaddrop-sync/sim";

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
  const store: { -readonly [Name in keyof BlobStore]: BlobStore[Name] } = {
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

  it("carries text that starts with a byte order mark, in keys and values", async () => {
    const slow = slowStore();
    const [a, b] = [await device(slow.store), await device(slow.store)];
    a.database.exec("INSERT INTO notes VALUES (char(0xFEFF) || 'k', char(0xFEFF) || 'marked'), ('k', 'plain')");
    await a.engine.sync();
    await b.engine.sync();
    expect(b.bodies()).toHaveLength(2);
    expect(b.bodies()).toEqual(a.bodies());
  });

  it("fails the pull when a file cannot be fetched, instead of counting it as unreadable", async () => {
    for (const code of ["DEADDROP_AUTH", "DEADDROP_UNREACHABLE", "DEADDROP_STORAGE"] as const) {
      const slow = slowStore();
      const [a, b] = [await device(slow.store), await device(slow.store)];
      a.database.exec("INSERT INTO notes VALUES ('x', '1')");
      await a.engine.flush();
      const get = slow.store.get;
      slow.store.get = async () => { throw new DeaddropError(code, "refused"); };
      await expect(b.engine.sync()).rejects.toMatchObject({ code });
      slow.store.get = get;
      expect((await b.engine.sync()).pull).toMatchObject({ applied: 1, unreadable: 0 });
    }
  });

  it("handles a later read failing before an earlier one", async () => {
    // An unhandled rejection ends a Node process, and fails this test run.
    const slow = slowStore();
    const [a, b] = [await device(slow.store), await device(slow.store)];
    for (let n = 0; n < 3; n += 1) {
      a.database.exec(`INSERT INTO notes VALUES ('n${n}', 'v')`);
      await a.engine.flush();
    }
    const get = slow.store.get;
    let reads = 0;
    slow.store.get = async (key) => {
      reads += 1;
      if (reads === 1) {
        await new Promise((resolve) => setTimeout(resolve, 30));
        return get(key);
      }
      throw new Error("connection dropped");
    };
    await expect(b.engine.pull()).rejects.toThrow("connection dropped");
  });
});
