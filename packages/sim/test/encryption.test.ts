import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { lww, openSync, toHex, type BlobStore, type Keyring } from "@byob-sync/core";
import { nodeSqliteDriver } from "@byob-sync/driver-node-sqlite";
import { Prng } from "@byob-sync/sim";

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
async function device(store: BlobStore, keyring?: Keyring) {
  const database = new DatabaseSync(":memory:");
  database.exec("CREATE TABLE notes (id TEXT PRIMARY KEY, body TEXT)");
  const engine = await openSync({ db: nodeSqliteDriver(database), store, schema, dataset: "enc", random: new Prng(seed++), ...(keyring ? { keyring } : {}) });
  const bodies = () => database.prepare("SELECT body FROM notes ORDER BY id").all().map((row) => row["body"]);
  return { database, engine, bodies };
}

const k1 = new Uint8Array(32).fill(1);
const k2 = new Uint8Array(32).fill(2);

describe("end-to-end encrypted sync", () => {
  it("syncs between key holders and stores no plaintext", async () => {
    const store = memoryStore();
    const a = await device(store, { current: "k1", keys: { k1 } });
    const b = await device(store, { current: "k1", keys: { k1 } });
    a.database.exec("INSERT INTO notes VALUES ('n1', 'my diary entry')");
    await a.engine.sync();
    expect((await b.engine.sync()).pull).toMatchObject({ applied: 1, rejected: 0 });
    expect(b.bodies()).toEqual(["my diary entry"]);
    const marker = toHex(new TextEncoder().encode("my diary"));
    for (const bytes of store.files.values()) expect(toHex(bytes)).not.toContain(marker);
  });

  it("a device without the key, or with the wrong one, merges nothing and says so", async () => {
    const store = memoryStore();
    const a = await device(store, { current: "k1", keys: { k1 } });
    a.database.exec("INSERT INTO notes VALUES ('n1', 'x')");
    await a.engine.flush();
    const keyless = await device(store);
    expect((await keyless.engine.pull())).toMatchObject({ applied: 0, rejected: 1 });
    const wrong = await device(store, { current: "k1", keys: { k1: k2 } });
    expect((await wrong.engine.pull())).toMatchObject({ applied: 0, rejected: 1 });
    expect([...keyless.bodies(), ...wrong.bodies()]).toEqual([]);
  });

  it("after a rotation, devices read old and new segments; a device holding only the old key catches up once given the new one", async () => {
    const store = memoryStore();
    const a = await device(store, { current: "k1", keys: { k1 } });
    a.database.exec("INSERT INTO notes VALUES ('n1', 'old')");
    await a.engine.flush();
    const rotated = await device(store, { current: "k2", keys: { k1, k2 } });
    await rotated.engine.pull();
    rotated.database.exec("INSERT INTO notes VALUES ('n2', 'new')");
    await rotated.engine.flush();

    const stale = await device(store, { current: "k1", keys: { k1 } });
    expect(await stale.engine.pull()).toMatchObject({ applied: 1, rejected: 1 });
    expect(stale.bodies()).toEqual(["old"]);
    // The app gives the device the new key: the rejected segment is retried.
    const caughtUp = await openSync({ db: nodeSqliteDriver(stale.database), store, schema, dataset: "enc", random: new Prng(99), keyring: { current: "k2", keys: { k1, k2 } } });
    expect(await caughtUp.pull()).toMatchObject({ applied: 1, rejected: 0 });
    expect(stale.bodies()).toEqual(["old", "new"]);
  });
});
