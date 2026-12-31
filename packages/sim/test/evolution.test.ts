import { describe, expect, it } from "vitest";
import { counter, custom, lww, type Schema } from "@deaddrop-sync/core";
import { memoryStore, openDevice, settle } from "./devices.ts";

const V1: Schema = { notes: { pk: "id", columns: { title: lww() } } };
const V1_DDL = "CREATE TABLE notes (id TEXT PRIMARY KEY, title)";
const V2: Schema = {
  notes: { pk: "id", columns: { title: lww(), body: lww({ preserve: true }), stars: counter(), pick: custom((a, b) => (a.writtenAt <= b.writtenAt ? a : b)), mood: lww() } },
  tags: { pk: "id", columns: { name: lww() } },
};
const V2_DDL = `CREATE TABLE notes (id TEXT PRIMARY KEY, title, body, stars INTEGER NOT NULL DEFAULT 0, pick, mood TEXT NOT NULL DEFAULT 'calm');
  CREATE TABLE tags (id TEXT PRIMARY KEY, name)`;
const MIGRATION = `ALTER TABLE notes ADD COLUMN body; ALTER TABLE notes ADD COLUMN stars INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE notes ADD COLUMN pick; ALTER TABLE notes ADD COLUMN mood TEXT NOT NULL DEFAULT 'calm';
  CREATE TABLE tags (id TEXT PRIMARY KEY, name)`;
const ALL = "SELECT id, title, body, stars, pick, mood FROM notes ORDER BY id";

describe("schema evolution", () => {
  it("shows rows written by older apps, with the new columns' defaults", async () => {
    const store = memoryStore();
    const old = await openDevice(store, V1, V1_DDL);
    const fresh = await openDevice(store, V2, V2_DDL);
    old.at(1, "INSERT INTO notes VALUES ('n', 'hello')");
    await settle(old, fresh);
    expect(fresh.rows(ALL)).toEqual([["n", "hello", null, 0, null, "calm"]]);
  });

  it("parks cells of unknown tables and columns, and shows them after the upgrade", async () => {
    const store = memoryStore();
    const old = await openDevice(store, V1, V1_DDL);
    const a = await openDevice(store, V2, V2_DDL);
    const b = await openDevice(store, V2, V2_DDL);
    a.at(1, "INSERT INTO notes VALUES ('n', 't', 'base', 1, NULL, 'glad'); INSERT INTO tags VALUES ('x', 'tag')");
    await settle(a, b, old);
    a.at(10, "UPDATE notes SET body = 'from a', stars = stars + 1, pick = 'early'");
    b.at(20, "UPDATE notes SET body = 'from b', stars = stars + 2, pick = 'late'");
    await a.engine.flush();
    await b.engine.flush();
    // The old app sees both edits before either author does, so only it can tell they conflict.
    await settle(old);
    old.at(30, "UPDATE notes SET title = 'old app edit'");
    await old.engine.sync();
    expect(old.rows("SELECT * FROM notes")).toEqual([["n", "old app edit"]]);

    await old.upgrade(V2, MIGRATION);
    expect(old.rows(ALL)).toEqual([["n", "old app edit", "from b", 4, "early", "glad"]]);
    expect(old.rows("SELECT * FROM tags")).toEqual([["x", "tag"]]);
    expect((await old.engine.conflicts()).map((conflict) => conflict.value)).toEqual(["from a"]);
    await settle(a, b, old);
    expect(a.rows(ALL)).toEqual(old.rows(ALL));
    expect(b.rows(ALL)).toEqual(old.rows(ALL));
  });

  it("passes on what it cannot read in its snapshots, unmerged", async () => {
    const store = memoryStore();
    const old = await openDevice(store, V1, V1_DDL, { snapshotEvery: 1 });
    const a = await openDevice(store, V2, V2_DDL);
    const b = await openDevice(store, V2, V2_DDL);
    a.at(10, "INSERT INTO notes VALUES ('n', 't', 'from a', 1, 'early', 'glad')");
    b.at(20, "INSERT INTO notes VALUES ('n', 't', 'from b', 2, 'late', 'sad')");
    await a.engine.flush();
    await b.engine.flush();
    await settle(old);
    const late = await openDevice(store, V2, V2_DDL);
    expect((await late.engine.pull()).snapshot).toBeDefined();
    expect(late.rows(ALL)).toEqual([["n", "t", "from b", 3, "early", "sad"]]);
    expect((await late.engine.conflicts()).map((conflict) => conflict.value)).toEqual(["from a"]);
  });

  it("syncs values a migration filled in, but never over a value another device already wrote", async () => {
    const store = memoryStore();
    const old = await openDevice(store, V1, V1_DDL);
    old.at(1, "INSERT INTO notes VALUES ('m', 'one'); INSERT INTO notes VALUES ('n', 'two')");
    const a = await openDevice(store, V2, V2_DDL);
    await settle(old, a);
    a.at(5, "UPDATE notes SET body = 'written' WHERE id = 'n'");
    await settle(a, old);
    old.at(50, "");
    await old.upgrade(V2, `${MIGRATION}; UPDATE notes SET body = 'migrated'`);
    await settle(old, a);
    for (const device of [old, a]) expect(device.rows("SELECT id, body FROM notes ORDER BY id")).toEqual([["m", "migrated"], ["n", "written"]]);
  });

  it("holds a row back while a NOT NULL column without a default is missing", async () => {
    const store = memoryStore();
    const old = await openDevice(store, V1, V1_DDL);
    const strict: Schema = { notes: { pk: "id", columns: { title: lww(), kind: lww() } } };
    const fresh = await openDevice(store, strict, "CREATE TABLE notes (id TEXT PRIMARY KEY, title, kind TEXT NOT NULL)");
    old.at(1, "INSERT INTO notes VALUES ('n', 'hello')");
    await settle(old, fresh);
    expect(fresh.rows("SELECT * FROM notes")).toEqual([]);
    await old.upgrade(strict, "ALTER TABLE notes ADD COLUMN kind TEXT NOT NULL DEFAULT 'essay'; UPDATE notes SET kind = 'poem'");
    await settle(old, fresh);
    expect(fresh.rows("SELECT * FROM notes")).toEqual([["n", "hello", "poem"]]);
  });

  it("drops a column once its triggers are dropped, and keeps syncing the rest", async () => {
    const store = memoryStore();
    const two: Schema = { notes: { pk: "id", columns: { title: lww(), body: lww() } } };
    const a = await openDevice(store, two, "CREATE TABLE notes (id TEXT PRIMARY KEY, title, body)");
    const b = await openDevice(store, two, "CREATE TABLE notes (id TEXT PRIMARY KEY, title, body)");
    a.at(1, "INSERT INTO notes VALUES ('n', 't', 'x')");
    await settle(a, b);
    await b.upgrade(V1, "DROP TRIGGER deaddrop_notes_ai; DROP TRIGGER deaddrop_notes_au; DROP TRIGGER deaddrop_notes_ad; ALTER TABLE notes DROP COLUMN body");
    a.at(2, "UPDATE notes SET title = 'u', body = 'y'");
    await settle(a, b);
    expect(b.rows("SELECT * FROM notes")).toEqual([["n", "u"]]);
    // Registering it again shows what arrived in between.
    await b.upgrade(two, "ALTER TABLE notes ADD COLUMN body");
    expect(b.rows("SELECT * FROM notes")).toEqual([["n", "u", "y"]]);
  });

  it("syncs a table wider than SQLite's 64-table join limit", async () => {
    const store = memoryStore();
    const names = Array.from({ length: 80 }, (_, index) => `c${index}`);
    const wide: Schema = { wide: { pk: "id", columns: Object.fromEntries(names.map((name) => [name, lww()])) } };
    const ddl = `CREATE TABLE wide (id TEXT PRIMARY KEY, ${names.join(", ")})`;
    const a = await openDevice(store, wide, ddl);
    const b = await openDevice(store, wide, ddl);
    a.at(1, `INSERT INTO wide VALUES ('w', ${names.map((_, index) => index).join(", ")})`);
    await settle(a, b);
    expect(b.rows("SELECT * FROM wide")).toEqual([["w", ...names.map((_, index) => index)]]);
  });

  it("refuses to change a column's policy in place", async () => {
    const store = memoryStore();
    const a = await openDevice(store, V1, V1_DDL);
    await expect(a.upgrade({ notes: { pk: "id", columns: { title: lww({ preserve: true }) } } })).rejects.toMatchObject({ code: "DEADDROP_SCHEMA" });
  });
});

describe("rows whose parent is missing", () => {
  const schema: Schema = {
    books: { pk: "id", columns: { name: lww() } },
    notes: { pk: "id", columns: { book: lww(), body: lww() }, parent: { table: "books", column: "book" } },
  };
  const ddl = "CREATE TABLE books (id TEXT PRIMARY KEY, name); CREATE TABLE notes (id TEXT PRIMARY KEY, book, body)";

  it("wait until the parent arrives, and stay when it is deleted", async () => {
    const store = memoryStore();
    const partial = memoryStore();
    const a = await openDevice(store, schema, ddl);
    const b = await openDevice(store, schema, ddl);
    const reader = await openDevice(partial, schema, ddl);
    a.at(1, "INSERT INTO books VALUES ('b', 'Dune')");
    await settle(a, b);
    const parentFiles = new Map(store.files);
    b.at(2, "INSERT INTO notes VALUES ('n', 'b', 'x'); INSERT INTO notes VALUES ('free', NULL, 'y')");
    await b.engine.flush();
    for (const [key, bytes] of store.files) if (!parentFiles.has(key)) partial.files.set(key, bytes);
    await reader.engine.pull();
    expect(reader.rows("SELECT id FROM notes")).toEqual([["free"]]);
    for (const [key, bytes] of parentFiles) partial.files.set(key, bytes);
    await reader.engine.pull();
    expect(reader.rows("SELECT id FROM notes ORDER BY id")).toEqual([["free"], ["n"]]);
    reader.at(9, "DELETE FROM books");
    await reader.engine.sync();
    expect(reader.rows("SELECT id FROM notes ORDER BY id")).toEqual([["free"], ["n"]]);
  });

  it("appear when this device creates the parent itself", async () => {
    const store = memoryStore();
    const a = await openDevice(store, schema, ddl);
    const b = await openDevice(store, schema, ddl);
    a.at(1, "INSERT INTO notes VALUES ('n', 'b', 'x')");
    await settle(a, b);
    expect(b.rows("SELECT id FROM notes")).toEqual([]);
    b.at(2, "INSERT INTO books VALUES ('b', 'Dune')");
    await b.engine.pull();
    expect(b.rows("SELECT id FROM notes")).toEqual([["n"]]);
  });

  it("need a registered parent table and column", async () => {
    await expect(openDevice(memoryStore(), { notes: { pk: "id", columns: { book: lww() }, parent: { table: "books", column: "book" } } }, "CREATE TABLE notes (id TEXT PRIMARY KEY, book)"))
      .rejects.toMatchObject({ code: "DEADDROP_SCHEMA" });
  });
});
