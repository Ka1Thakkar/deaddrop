import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { lww, openSync, type BlobStore, type SyncOptions } from "@deaddrop-sync/core";
import { nodeSqliteDriver } from "@deaddrop-sync/driver-node-sqlite";
import { Prng } from "@deaddrop-sync/sim";

const schema = { notes: { pk: "id", columns: { body: lww() } } };

function memoryStore(): BlobStore & { files: Map<string, Uint8Array> } {
  const files = new Map<string, Uint8Array>();
  return {
    files,
    async put(key, bytes) { files.set(key, bytes); },
    async get(key) { return files.get(key); },
    async list(prefix) { return [...files.keys()].filter((key) => key.startsWith(prefix)); },
    async delete(key) { files.delete(key); },
  };
}

let seed = 1;
async function device(store: BlobStore, options: Partial<SyncOptions> = {}) {
  const database = new DatabaseSync(":memory:");
  database.exec("CREATE TABLE notes (id TEXT PRIMARY KEY, body TEXT)");
  const engine = await openSync({ db: nodeSqliteDriver(database), store, schema, dataset: "rb", random: new Prng(seed++), ...options });
  const bodies = () => database.prepare("SELECT id, body FROM notes ORDER BY id").all().map((row) => `${row["id"]}=${row["body"]}`);
  return { database, engine, bodies };
}

/** Storage loses every file written since `before` was taken, as a provider restoring a backup would. */
function rollBack(store: { files: Map<string, Uint8Array> }, before: ReadonlySet<string>): string[] {
  const lost = [...store.files.keys()].filter((key) => !before.has(key));
  for (const key of lost) store.files.delete(key);
  return lost;
}

describe("storage rollback", () => {
  it("a reader reports a file it applied that disappears, until something explains it", async () => {
    const store = memoryStore();
    const a = await device(store);
    const b = await device(store);
    a.database.exec("INSERT INTO notes VALUES ('n1', 'one')");
    await a.engine.flush();
    const before = new Set(store.files.keys());
    a.database.exec("INSERT INTO notes VALUES ('n2', 'two')");
    await a.engine.flush();
    await b.engine.pull();
    rollBack(store, before);
    expect((await b.engine.pull()).vanished).toBe(1);
    expect((await b.engine.pull()).vanished).toBe(1);
  });

  it("a listing that misses a file is not taken as the file vanishing", async () => {
    const store = memoryStore();
    const hidden = new Set<string>();
    const flaky: BlobStore = { ...store, list: async (prefix) => (await store.list(prefix)).filter((key) => !hidden.has(key)) };
    const a = await device(store);
    const b = await device(flaky);
    a.database.exec("INSERT INTO notes VALUES ('n1', 'one')");
    await a.engine.flush();
    await b.engine.pull();
    for (const key of store.files.keys()) hidden.add(key);
    expect((await b.engine.pull()).vanished).toBe(0);
  });

  it("files compaction deletes are not reported", async () => {
    const store = memoryStore();
    let now = 1_000;
    const a = await device(store, { checkpointEvery: 3, compactAfterMs: 0, clock: { now: () => now } });
    const b = await device(store);
    for (let n = 0; n < 7; n += 1) {
      a.database.exec(`INSERT OR REPLACE INTO notes VALUES ('n${n % 2}', 'v${n}')`);
      await a.engine.flush();
      expect((await b.engine.pull()).vanished).toBe(0);
    }
    now += 1;
    await a.engine.flush();
    expect([...store.files.keys()].filter((key) => key.endsWith(".seg")).length).toBeLessThan(7);
    expect((await b.engine.pull()).vanished).toBe(0);
    expect(b.bodies()).toEqual(a.bodies());
  });

  it("a writer republishes what storage lost, so readers stop reporting it and new devices get it", async () => {
    const store = memoryStore();
    const a = await device(store);
    const b = await device(store);
    a.database.exec("INSERT INTO notes VALUES ('n1', 'one')");
    await a.engine.flush();
    const before = new Set(store.files.keys());
    a.database.exec("INSERT INTO notes VALUES ('n2', 'two')");
    await a.engine.flush();
    await b.engine.pull();
    rollBack(store, before);
    expect((await b.engine.pull()).vanished).toBe(1);
    const repair = await a.engine.flush();
    expect(repair.cells).toBe(0);
    expect(repair.checkpoint).toBeDefined();
    expect((await b.engine.pull()).vanished).toBe(0);
    expect((await a.engine.flush()).checkpoint).toBeUndefined();
    const c = await device(store);
    await c.engine.pull();
    expect(c.bodies()).toEqual(["n1=one", "n2=two"]);
  });

  it("a writer republishes a lost checkpoint whose segments compaction already deleted", async () => {
    const store = memoryStore();
    let now = 1_000;
    const a = await device(store, { checkpointEvery: 2, compactAfterMs: 0, clock: { now: () => now } });
    a.database.exec("INSERT INTO notes VALUES ('n0', 'zero')");
    await a.engine.flush();
    const before = new Set(store.files.keys());
    for (let n = 1; n <= 3; n += 1) {
      a.database.exec(`INSERT INTO notes VALUES ('n${n}', 'v${n}')`);
      await a.engine.flush();
    }
    now += 1;
    await a.engine.flush();
    const b = await device(store);
    await b.engine.pull();
    rollBack(store, before);
    expect([...store.files.keys()].some((key) => key.endsWith(".ckpt"))).toBe(false);
    expect((await b.engine.pull()).vanished).toBeGreaterThan(0);
    expect((await a.engine.flush()).checkpoint).toBeDefined();
    expect((await b.engine.pull()).vanished).toBe(0);
    const c = await device(store);
    await c.engine.pull();
    expect(c.bodies()).toEqual(a.bodies());
  });

  it("a writer also republishes a lost file whose put landed but reported failure, once it has seen it", async () => {
    const store = memoryStore();
    let failNextPut = false;
    const failing: BlobStore = {
      ...store,
      put: async (key, bytes) => {
        await store.put(key, bytes);
        if (failNextPut) { failNextPut = false; throw new Error("connection reset"); }
      },
    };
    const a = await device(failing);
    const b = await device(store);
    a.database.exec("INSERT INTO notes VALUES ('n0', 'zero')");
    await a.engine.flush();
    const before = new Set(store.files.keys());
    a.database.exec("INSERT INTO notes VALUES ('n1', 'one')");
    failNextPut = true;
    await expect(a.engine.flush()).rejects.toThrow("connection reset");
    await a.engine.pull();
    await b.engine.pull();
    rollBack(store, before);
    expect((await b.engine.pull()).vanished).toBe(1);
    expect((await a.engine.flush()).checkpoint).toBeDefined();
    expect((await b.engine.pull()).vanished).toBe(0);
    expect(b.bodies()).toEqual(["n0=zero", "n1=one"]);
  });

  it("a writer whose repair checkpoint would be too large republishes its cells as segments instead", async () => {
    const store = memoryStore();
    const a = await device(store, { maxSegmentBytes: 4096, checkpointEvery: 1_000 });
    const body = (n: number) => `${n}`.padEnd(1_000, "x");
    a.database.exec(`INSERT INTO notes VALUES ('n0', '${body(0)}')`);
    await a.engine.flush();
    const before = new Set(store.files.keys());
    for (let n = 1; n < 10; n += 1) {
      a.database.exec(`INSERT INTO notes VALUES ('n${n}', '${body(n)}')`);
      await a.engine.flush();
    }
    rollBack(store, before);
    expect((await a.engine.flush()).checkpoint).toBeUndefined();
    let republished = 0;
    for (let round = 0; round < 10; round += 1) republished += (await a.engine.flush()).cells;
    expect(republished).toBe(20);
    expect((await a.engine.flush()).cells).toBe(0);
    const c = await device(store);
    await c.engine.pull();
    expect(c.bodies()).toEqual(a.bodies());
  });
});
