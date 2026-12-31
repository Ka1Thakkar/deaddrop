import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { decodeSegment, lww, openSync, type BlobStore, type SyncOptions } from "@deaddrop-sync/core";
import { nodeSqliteDriver } from "@deaddrop-sync/driver-node-sqlite";
import { Prng } from "@deaddrop-sync/sim";

const schema = { notes: { pk: "id", columns: { body: lww() } } };

/** In-memory store that counts reads, so tests can see what a pull fetched. */
function countingStore() {
  const files = new Map<string, Uint8Array>();
  const gets: string[] = [];
  const store: BlobStore = {
    async put(key, bytes) { files.set(key, bytes); },
    async get(key) { gets.push(key); return files.get(key); },
    async list(prefix) { return [...files.keys()].filter((key) => key.startsWith(prefix)); },
    async delete(key) { files.delete(key); },
  };
  return { store, files, gets };
}

let seed = 1;
async function device(store: BlobStore, options: Partial<SyncOptions> = {}) {
  const database = new DatabaseSync(":memory:");
  database.exec("CREATE TABLE notes (id TEXT PRIMARY KEY, body TEXT)");
  const engine = await openSync({ db: nodeSqliteDriver(database), store, schema, dataset: "snap", random: new Prng(seed++), ...options });
  const bodies = () => database.prepare("SELECT id, body FROM notes ORDER BY id").all().map((row) => `${row["id"]}=${row["body"]}`);
  return { database, engine, bodies };
}

describe("bootstrap snapshots", () => {
  it("a new device starts from a snapshot and fetches only the files after it", async () => {
    const { store, files, gets } = countingStore();
    const a = await device(store, { snapshotEvery: 6 });
    const b = await device(store);
    for (let n = 0; n < 8; n += 1) {
      (n % 2 ? b : a).database.exec(`INSERT OR REPLACE INTO notes VALUES ('n${n % 3}', 'v${n}')`);
      await a.engine.sync();
      await b.engine.sync();
    }
    await a.engine.sync();
    expect([...files.keys()].filter((key) => key.endsWith(".snap"))).toHaveLength(1);

    gets.length = 0;
    const fresh = await device(store);
    const result = await fresh.engine.pull();
    expect(fresh.bodies()).toEqual(a.bodies());
    expect(fresh.bodies()).toEqual(b.bodies());
    const segmentsFetched = gets.filter((key) => key.endsWith(".seg")).length;
    const segmentsStored = [...files.keys()].filter((key) => key.endsWith(".seg")).length;
    expect(gets.filter((key) => key.endsWith(".snap"))).toHaveLength(1);
    expect(segmentsFetched).toBeLessThan(segmentsStored / 2);
    expect(result.applied).toBe(1 + segmentsFetched);
    expect(result.snapshot).toMatch(/\.snap$/);
  });

  it("a device that has already synced never reads snapshots", async () => {
    const { store, gets } = countingStore();
    const a = await device(store, { snapshotEvery: 2 });
    const b = await device(store);
    for (let n = 0; n < 6; n += 1) {
      a.database.exec(`INSERT OR REPLACE INTO notes VALUES ('n${n}', 'v${n}')`);
      await a.engine.sync();
      await b.engine.sync();
    }
    expect(gets.some((key) => key.endsWith(".snap"))).toBe(false);
    expect(b.bodies()).toEqual(a.bodies());
  });

  it("does not snapshot while local changes are unflushed", async () => {
    const { store, files } = countingStore();
    const a = await device(store, { snapshotEvery: 1, maxCellsPerSegment: 2 });
    a.database.exec("INSERT INTO notes VALUES ('x', '1'), ('y', '2'), ('z', '3')");
    // Two cells per segment: the first flush leaves cells pending.
    await a.engine.flush();
    expect([...files.keys()].some((key) => key.endsWith(".snap"))).toBe(false);
  });

  it("writing more snapshots than segments is not mistaken for a restore", async () => {
    const { store } = countingStore();
    const a = await device(store, { snapshotEvery: 1 });
    const b = await device(store);
    a.database.exec("INSERT INTO notes VALUES ('a', '1')");
    await a.engine.sync();
    for (let n = 0; n < 4; n += 1) {
      b.database.exec(`INSERT OR REPLACE INTO notes VALUES ('b', '${n}')`);
      await b.engine.sync();
      await a.engine.sync();
    }
    const site = await a.engine.siteId();
    a.database.exec("UPDATE notes SET body = '2' WHERE id = 'a'");
    expect((await a.engine.flush()).newSiteId).toBeUndefined();
    expect(await a.engine.siteId()).toBe(site);
  });

  it("a snapshot's frontier names only files still in storage, however long the history", async () => {
    const { store, files } = countingStore();
    let now = 1_000;
    const a = await device(store, { checkpointEvery: 3, compactAfterMs: 0, clock: { now: () => now } });
    const b = await device(store, { snapshotEvery: 40 });
    for (let n = 0; n < 60; n += 1) {
      a.database.exec(`INSERT OR REPLACE INTO notes VALUES ('n${n % 4}', 'v${n}')`);
      now += 1;
      await a.engine.flush();
      await b.engine.pull();
    }
    const written = (await b.engine.flush()).snapshot;
    expect(written).toBeDefined();
    const site = written!.split("/").at(-3)!;
    const snapshot = decodeSegment(files.get(written!)!, { dataset: "snap", site, name: written!.split("/").at(-1)! });
    const prefix = "deaddrop/v1/snap/sites/";
    expect(snapshot.frontier!.filter((entry) => !files.has(prefix + entry))).toEqual([]);
    const c = await device(store);
    expect((await c.engine.pull()).snapshot).toBe(written);
    expect(c.bodies()).toEqual(a.bodies());
  });
});
