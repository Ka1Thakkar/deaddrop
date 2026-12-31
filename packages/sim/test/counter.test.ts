import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { counter, lww, type Schema } from "@deaddrop-sync/core";
import { restoreDatabase, snapshotDatabase } from "@deaddrop-sync/sim";
import { memoryStore, openDevice, settle } from "./devices.ts";

const SCHEMA: Schema = { posts: { pk: "id", columns: { title: lww(), likes: counter() } } };
const DDL = "CREATE TABLE posts (id TEXT PRIMARY KEY, title, likes INTEGER NOT NULL DEFAULT 0)";

describe("counter()", () => {
  it("adds concurrent increments and decrements made with plain SQL", async () => {
    const store = memoryStore();
    const a = await openDevice(store, SCHEMA, DDL);
    const b = await openDevice(store, SCHEMA, DDL);
    a.at(1, "INSERT INTO posts VALUES ('p', 't', 10)");
    await settle(a, b);
    a.at(2, "UPDATE posts SET likes = likes + 1; UPDATE posts SET likes = likes + 1");
    b.at(3, "UPDATE posts SET likes = likes - 5, title = 'u'");
    await settle(a, b);
    for (const device of [a, b]) expect(device.rows("SELECT likes, title FROM posts")).toEqual([[7, "u"]]);
    b.at(4, "UPDATE posts SET likes = 0");
    await settle(a, b);
    expect(a.rows("SELECT likes FROM posts")).toEqual([[0]]);
  });

  it("starts from the inserted value when a deleted row is inserted again", async () => {
    const store = memoryStore();
    const a = await openDevice(store, SCHEMA, DDL);
    const b = await openDevice(store, SCHEMA, DDL);
    a.at(1, "INSERT INTO posts VALUES ('p', 't', 10)");
    await settle(a, b);
    b.at(2, "DELETE FROM posts");
    b.at(3, "INSERT INTO posts VALUES ('p', 't', 3)");
    await settle(a, b);
    for (const device of [a, b]) expect(device.rows("SELECT likes FROM posts")).toEqual([[3]]);
  });

  it("adds an insert to counts that arrived before the row they belong to", async () => {
    const store = memoryStore();
    const [a, b, c] = [await openDevice(store, SCHEMA, DDL), await openDevice(store, SCHEMA, DDL), await openDevice(store, SCHEMA, DDL)];
    a.at(1, "INSERT INTO posts VALUES ('p', 't', 1)");
    await a.engine.sync();
    const [creation] = [...store.files].filter(([key]) => key.endsWith(".seg"));
    await b.engine.sync();
    b.at(2, "UPDATE posts SET likes = likes + 1");
    await b.engine.sync();
    // c gets b's file first, so it does not know the row exists.
    store.files.delete(creation![0]);
    await c.engine.pull();
    expect(c.rows("SELECT * FROM posts")).toEqual([]);
    c.at(3, "INSERT INTO posts VALUES ('p', 't', 1)");
    expect(c.rows("SELECT likes FROM posts")).toEqual([[2]]);
    store.files.set(...creation!);
    await settle(a, b, c);
    for (const device of [a, b, c]) expect(device.rows("SELECT likes FROM posts")).toEqual([[3]]);
  });

  it("keeps recording when showing those counts fails, and records what the app's own triggers write", async () => {
    const schema: Schema = { ...SCHEMA, log: { pk: "id", columns: { note: lww() } } };
    for (const failing of [true, false]) {
      const store = memoryStore();
      const ddl = `${DDL}; CREATE TABLE log (id TEXT PRIMARY KEY, note)`;
      const [a, b, c] = [await openDevice(store, schema, ddl), await openDevice(store, schema, ddl), await openDevice(store, schema, ddl)];
      a.at(1, "INSERT INTO posts VALUES ('p', 't', 1)");
      await a.engine.sync();
      const [creation] = [...store.files].filter(([key]) => key.endsWith(".seg"));
      await b.engine.sync();
      b.at(2, "UPDATE posts SET likes = likes + 1");
      await b.engine.sync();
      store.files.delete(creation![0]);
      await c.engine.pull();
      c.database.exec(`CREATE TRIGGER app AFTER UPDATE ON posts BEGIN ${failing ? "SELECT RAISE(FAIL, 'no')" : "INSERT INTO log VALUES ('l', 'seen')"}; END`);
      const insert = () => c.at(3, "INSERT INTO posts VALUES ('p', 't', 1)");
      if (failing) expect(insert).toThrow("no");
      else insert();
      c.database.exec("DROP TRIGGER app");
      c.at(4, "INSERT INTO posts VALUES ('q', 't', 5)");
      store.files.set(...creation!);
      await settle(a, b, c);
      expect(a.rows("SELECT likes FROM posts WHERE id = 'q'")).toEqual([[5]]);
      expect(a.rows("SELECT note FROM log")).toEqual(failing ? [] : [["seen"]]);
    }
  });

  it("refuses values that are not integers, and columns that do not default to 0", async () => {
    const store = memoryStore();
    const a = await openDevice(store, SCHEMA, DDL);
    expect(() => a.at(1, "INSERT INTO posts VALUES ('p', 't', 1.5)")).toThrow(/integer/);
    for (const likes of ["likes INTEGER", "likes INTEGER NOT NULL DEFAULT 1", "likes INTEGER DEFAULT 0"]) {
      await expect(openDevice(store, SCHEMA, `CREATE TABLE posts (id TEXT PRIMARY KEY, title, ${likes})`)).rejects.toMatchObject({ code: "DEADDROP_SCHEMA" });
    }
  });

  it("counts a value every device's migration fills in once", async () => {
    const store = memoryStore();
    const before: Schema = { posts: { pk: "id", columns: { title: lww() } } };
    const a = await openDevice(store, before, "CREATE TABLE posts (id TEXT PRIMARY KEY, title)");
    const b = await openDevice(store, before, "CREATE TABLE posts (id TEXT PRIMARY KEY, title)");
    a.at(1, "INSERT INTO posts VALUES ('p', 't')");
    await settle(a, b);
    const migration = "ALTER TABLE posts ADD COLUMN likes INTEGER NOT NULL DEFAULT 0; UPDATE posts SET likes = 3";
    await a.upgrade(SCHEMA, migration);
    await b.upgrade(SCHEMA, migration);
    a.at(5, "UPDATE posts SET likes = likes + 1");
    b.at(6, "UPDATE posts SET likes = likes + 1");
    await settle(a, b);
    for (const device of [a, b]) expect(device.rows("SELECT likes FROM posts")).toEqual([[5]]);
  });

  it("keeps increments made on both sides of a restored backup", async () => {
    const store = memoryStore();
    const a = await openDevice(store, SCHEMA, DDL);
    a.at(1, "INSERT INTO posts VALUES ('p', 't', 3)");
    await settle(a);
    const backup = snapshotDatabase(a.database);
    a.at(2, "UPDATE posts SET likes = likes + 4");
    await settle(a);
    const restored = await openDevice(store, SCHEMA, "", {}, restoreDatabase(backup) as DatabaseSync);
    restored.at(9, "UPDATE posts SET likes = likes + 1");
    await settle(restored, a);
    for (const device of [a, restored]) expect(device.rows("SELECT likes FROM posts")).toEqual([[8]]);
  });

  it("a restored copy agrees with files it had merged but never recorded writing", async () => {
    const store = memoryStore();
    let fail = false;
    const flaky = { ...store, put: async (key: string, bytes: Uint8Array) => {
      await store.put(key, bytes);
      if (fail) throw new Error("connection reset");
    } };
    const a = await openDevice(flaky, SCHEMA, DDL, { maxCellsPerSegment: 3 });
    a.at(1, "INSERT INTO posts VALUES ('p', 't', 3)");
    await a.engine.sync();
    a.at(2, "UPDATE posts SET likes = likes + 4");
    fail = true;
    await expect(a.engine.flush()).rejects.toThrow("connection reset");
    fail = false;
    await a.engine.pull();
    const backup = snapshotDatabase(a.database);
    // Sorts first and fills the segment, so 'p' is not written again.
    a.at(3, "INSERT INTO posts VALUES ('a', 't', 1)");
    await a.engine.flush();
    const restored = await openDevice(store, SCHEMA, "", {}, restoreDatabase(backup) as DatabaseSync);
    const reader = await openDevice(store, SCHEMA, DDL);
    await settle(restored, reader);
    expect(restored.rows("SELECT * FROM posts ORDER BY id")).toEqual(reader.rows("SELECT * FROM posts ORDER BY id"));
  });
});
