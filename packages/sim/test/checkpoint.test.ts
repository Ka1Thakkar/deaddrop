import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { lww, openSync, type BlobStore, type SyncOptions } from "@deaddrop-sync/core";
import { nodeSqliteDriver } from "@deaddrop-sync/driver-node-sqlite";
import { Prng } from "@deaddrop-sync/sim";
import { restoreDatabase, snapshotDatabase } from "@deaddrop-sync/sim";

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
async function device(store: BlobStore, options: Partial<SyncOptions> = {}, database = newDatabase()) {
  const engine = await openSync({ db: nodeSqliteDriver(database), store, schema, dataset: "ck", random: new Prng(seed++), ...options });
  const bodies = () => database.prepare("SELECT id, body FROM notes ORDER BY id").all().map((row) => `${row["id"]}=${row["body"]}`);
  return { database, engine, bodies };
}
function newDatabase() {
  const database = new DatabaseSync(":memory:");
  database.exec("CREATE TABLE notes (id TEXT PRIMARY KEY, body TEXT)");
  return database;
}
const kinds = (store: { files: Map<string, Uint8Array> }) => {
  const names = [...store.files.keys()];
  return { seg: names.filter((n) => n.endsWith(".seg")).length, ckpt: names.filter((n) => n.endsWith(".ckpt")).length };
};

async function writeHistory(engine: { flush(): Promise<unknown> }, database: DatabaseSync, rounds: number) {
  for (let n = 0; n < rounds; n += 1) {
    database.exec(`INSERT OR REPLACE INTO notes VALUES ('n${n % 3}', 'v${n}')`);
    await engine.flush();
  }
}

describe("checkpoints and compaction", () => {
  it("checkpoints every N segments, deletes what they cover, and a new device catches up from them", async () => {
    const store = memoryStore();
    let now = 1_000;
    const a = await device(store, { checkpointEvery: 3, compactAfterMs: 0, clock: { now: () => now } });
    await writeHistory(a.engine, a.database, 7);
    now += 1;
    await a.engine.flush();
    // Seven segments: checkpoints at 3 and 6 cover 1–6, which are deleted; segment 7 remains.
    expect(kinds(store)).toEqual({ seg: 1, ckpt: 1 });
    const b = await device(store);
    expect(await b.engine.pull()).toMatchObject({ applied: 2, unreadable: 0 });
    expect(b.bodies()).toEqual(a.bodies());
    expect(b.bodies()).toEqual(["n0=v6", "n1=v4", "n2=v5"]);
  });

  it("keeps covered segments until the grace period has passed", async () => {
    const store = memoryStore();
    let now = 1_000;
    const a = await device(store, { checkpointEvery: 2, compactAfterMs: 10_000, clock: { now: () => now } });
    await writeHistory(a.engine, a.database, 4);
    expect(kinds(store)).toEqual({ seg: 4, ckpt: 2 });
    now += 9_999;
    await a.engine.flush();
    expect(kinds(store).seg).toBe(4);
    now += 1;
    expect((await a.engine.flush()).deleted).toBe(5);
    expect(kinds(store)).toEqual({ seg: 0, ckpt: 1 });
  });

  it("keeps a segment whose put failed after landing until all its cells were written again", async () => {
    const store = memoryStore();
    let fail = false;
    const flaky: BlobStore = {
      ...store,
      async put(key, bytes) {
        await store.put(key, bytes);
        if (fail && key.endsWith(".seg")) throw new Error("connection reset");
      },
    };
    const a = await device(flaky, { maxCellsPerSegment: 4, checkpointEvery: 1, compactAfterMs: 0, clock: { now: () => 5 } });
    a.database.exec("INSERT INTO notes VALUES ('x', '1'), ('y', '2')");
    fail = true;
    await expect(a.engine.flush()).rejects.toThrow("connection reset");
    fail = false;
    // This row sorts first, so the next segment has no room for 'y'.
    a.database.exec("INSERT INTO notes VALUES ('a', '3')");
    await a.engine.flush();
    const reader = await device(store);
    await reader.engine.pull();
    expect(reader.bodies()).toEqual(["a=3", "x=1", "y=2"]);
    await a.engine.flush();
    a.database.exec("UPDATE notes SET body = '4' WHERE id = 'a'");
    await a.engine.flush();
    expect(kinds(store).seg).toBe(0);
  });

  it("never deletes without a clock", async () => {
    const store = memoryStore();
    const a = await device(store, { checkpointEvery: 2, compactAfterMs: 0 });
    await writeHistory(a.engine, a.database, 6);
    expect(kinds(store)).toEqual({ seg: 6, ckpt: 3 });
  });

  it("does not delete when its checkpoint cannot be read back intact", async () => {
    const store = memoryStore();
    const truncating: BlobStore = { ...store, get: async (key) => (key.endsWith(".ckpt") ? store.files.get(key)?.slice(0, 10) : store.files.get(key)) };
    const a = await device(truncating, { checkpointEvery: 2, compactAfterMs: 0, clock: { now: () => 5 } });
    await writeHistory(a.engine, a.database, 4);
    expect(kinds(store)).toEqual({ seg: 4, ckpt: 2 });
  });

  it("a device restored from a backup taken before compaction takes a new site id", async () => {
    const store = memoryStore();
    const a = await device(store, { checkpointEvery: 2, compactAfterMs: 0, clock: { now: () => 5 } });
    await writeHistory(a.engine, a.database, 1);
    const backup = snapshotDatabase(a.database);
    const site = await a.engine.siteId();
    await writeHistory(a.engine, a.database, 3);
    // Segments 1–4 are all deleted: only the checkpoint shows how far this site got.
    expect(kinds(store)).toEqual({ seg: 0, ckpt: 1 });
    const restored = await device(store, {}, restoreDatabase(backup));
    restored.database.exec("INSERT INTO notes VALUES ('after', 'restore')");
    const result = await restored.engine.flush();
    expect(result.newSiteId).toBeDefined();
    expect(result.newSiteId).not.toBe(site);
    await restored.engine.pull();
    const fresh = await device(store);
    await fresh.engine.pull();
    expect(fresh.bodies()).toEqual(restored.bodies());
  });

  it("a restored device that cannot see its own files and reuses a seq still reaches readers", async () => {
    const store = memoryStore();
    const a = await device(store, { checkpointEvery: 1, compactAfterMs: 0, clock: { now: () => 5 } });
    await writeHistory(a.engine, a.database, 1);
    const backup = snapshotDatabase(a.database);
    await writeHistory(a.engine, a.database, 2);
    const reader = await device(store);
    await reader.engine.pull();

    // The restored copy's listing misses its own site, so restore detection
    // cannot fire, and it writes seq 2 again under the same site id.
    const site = await a.engine.siteId();
    const blind: BlobStore = { ...store, list: async (prefix) => (await store.list(prefix)).filter((key) => !key.includes(site)) };
    const restored = await device(blind, { checkpointEvery: 1, compactAfterMs: 0, clock: { now: () => 5 } }, restoreDatabase(backup));
    restored.database.exec("INSERT INTO notes VALUES ('twin', 'edit')");
    const result = await restored.engine.flush();
    expect(result.newSiteId).toBeUndefined();
    expect(result.segment).toMatch(new RegExp(`${site}/seg/000000000002-`));

    await reader.engine.pull();
    expect(reader.bodies()).toContain("twin=edit");
    // And the original's checkpoint still reaches a fresh device.
    const fresh = await device(store);
    await fresh.engine.pull();
    expect(fresh.bodies()).toEqual(expect.arrayContaining(["n1=v1", "twin=edit"]));
  });

  it("compaction also deletes segments whose put landed but reported failure, and repairs nothing for ones that never landed", async () => {
    const store = memoryStore();
    let now = 1_000;
    let failure: "after" | "before" | undefined;
    const failing: BlobStore = {
      ...store,
      put: async (key, bytes) => {
        if (failure === "before") { failure = undefined; throw new Error("connection refused"); }
        await store.put(key, bytes);
        if (failure === "after") { failure = undefined; throw new Error("connection reset"); }
      },
    };
    const a = await device(failing, { checkpointEvery: 3, compactAfterMs: 0, clock: { now: () => now } });
    a.database.exec("INSERT INTO notes VALUES ('n0', 'v0')");
    await a.engine.flush();
    a.database.exec("INSERT INTO notes VALUES ('n1', 'v1')");
    failure = "after";
    await expect(a.engine.flush()).rejects.toThrow("connection reset");
    const orphan = [...store.files.keys()].find((key) => key.includes("/seg/000000000002-"));
    expect(orphan).toBeDefined();
    a.database.exec("INSERT INTO notes VALUES ('n2', 'v2')");
    failure = "before";
    await expect(a.engine.flush()).rejects.toThrow("connection refused");
    // Not due yet: two segments recorded since the start, and nothing was lost.
    expect((await a.engine.flush()).checkpoint).toBeUndefined();
    now += 1;
    a.database.exec("INSERT INTO notes VALUES ('n3', 'v3')");
    const due = await a.engine.flush();
    expect(due.checkpoint).toBeDefined();
    expect(store.files.has(orphan!)).toBe(false);
    const fresh = await device(store);
    await fresh.engine.pull();
    expect(fresh.bodies()).toEqual(["n0=v0", "n1=v1", "n2=v2", "n3=v3"]);
  });
});
