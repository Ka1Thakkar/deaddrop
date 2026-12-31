import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { lww, openSync, type BlobStore, type SyncOptions } from "@deaddrop-sync/core";
import { nodeSqliteDriver } from "@deaddrop-sync/driver-node-sqlite";
import { Prng } from "@deaddrop-sync/sim";

const schema = { notes: { pk: "id", columns: { body: lww() } } };
const LIMIT = 4_096;

function memoryStore() {
  const files = new Map<string, Uint8Array>();
  const store: BlobStore = {
    async put(key, bytes) { files.set(key, bytes); },
    async get(key) { return files.get(key); },
    async list(prefix) { return [...files.keys()].filter((key) => key.startsWith(prefix)); },
    async delete(key) { files.delete(key); },
  };
  return { store, files };
}

let seed = 1;
async function device(store: BlobStore, options: Partial<SyncOptions> = {}) {
  const database = new DatabaseSync(":memory:");
  database.exec("CREATE TABLE notes (id TEXT PRIMARY KEY, body)");
  const engine = await openSync({ db: nodeSqliteDriver(database), store, schema, dataset: "lim", random: new Prng(seed++), maxSegmentBytes: LIMIT, ...options });
  const ids = () => database.prepare("SELECT id FROM notes ORDER BY id").all().map((row) => row["id"]);
  const dirty = () => Number(database.prepare("SELECT count(*) AS n FROM deaddrop_dirty").get()!["n"]);
  return { database, engine, ids, dirty };
}

for (const encrypted of [false, true]) {
  const keyring = encrypted ? { keyring: { current: "k1", keys: { k1: new Uint8Array(32).fill(7) } } } : {};
  describe(`segment size limit (${encrypted ? "sealed" : "plaintext"})`, () => {
    it("keeps a row too large for any segment pending, reports it, and still syncs the rest", async () => {
      const { store, files } = memoryStore();
      const a = await device(store, keyring);
      a.database.prepare("INSERT INTO notes VALUES ('big', ?)").run(new Uint8Array(LIMIT));
      a.database.exec("INSERT INTO notes VALUES ('s1', 'x'), ('s2', 'y')");
      const result = await a.engine.flush();
      expect(result).toMatchObject({ cells: 4, oversized: 1 });
      expect(a.dirty()).toBe(2);
      for (const bytes of files.values()) expect(bytes.length).toBeLessThanOrEqual(LIMIT);
      const b = await device(store, keyring);
      await b.engine.pull();
      expect(b.ids()).toEqual(["s1", "s2"]);
    });

    it("splits many rows across segments that each fit", async () => {
      const { store, files } = memoryStore();
      const a = await device(store, keyring);
      const insert = a.database.prepare("INSERT INTO notes VALUES (?, ?)");
      for (let n = 0; n < 60; n += 1) insert.run(`r${String(n).padStart(2, "0")}`, "z".repeat(150));
      let flushes = 0;
      while (a.dirty() > 0) {
        await a.engine.flush();
        flushes += 1;
        expect(flushes).toBeLessThan(20);
      }
      expect(flushes).toBeGreaterThan(1);
      for (const bytes of files.values()) expect(bytes.length).toBeLessThanOrEqual(LIMIT);
      const b = await device(store, keyring);
      await b.engine.pull();
      expect(b.ids()).toHaveLength(60);
    });

    it("skips a checkpoint or snapshot that would exceed the limit", async () => {
      const { store, files } = memoryStore();
      const a = await device(store, { ...keyring, checkpointEvery: 1, snapshotEvery: 1 });
      const insert = a.database.prepare("INSERT INTO notes VALUES (?, ?)");
      for (let n = 0; n < 60; n += 1) {
        insert.run(`r${n}`, "z".repeat(150));
        await a.engine.flush();
      }
      for (const bytes of files.values()) expect(bytes.length).toBeLessThanOrEqual(LIMIT);
      expect(a.dirty()).toBe(0);
    });
  });
}
