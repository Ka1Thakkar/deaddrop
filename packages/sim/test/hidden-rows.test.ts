/** Rows a device holds but does not show yet, and rows whose new parent has not arrived. */

import { describe, expect, it } from "vitest";
import { counter, custom, lww, type Schema } from "@deaddrop-sync/core";
import { memoryStore, openDevice, settle } from "./devices.ts";

const conflicts = async (device: Awaited<ReturnType<typeof openDevice>>) => (await device.engine.conflicts()).map((conflict) => conflict.value);

describe("a visible row whose new parent has not arrived", () => {
  const schema: Schema = {
    books: { pk: "id", columns: { name: lww() } },
    notes: { pk: "id", columns: { book: lww(), body: lww({ preserve: true }) }, parent: { table: "books", column: "book" } },
  };
  const ddl = "CREATE TABLE books (id TEXT PRIMARY KEY, name); CREATE TABLE notes (id TEXT PRIMARY KEY, book, body, draft_open INTEGER)";

  it("shows its new values at once, so an edit never replaces text the user was not shown", async () => {
    const store = memoryStore();
    const partial = memoryStore();
    const a = await openDevice(store, schema, ddl);
    const c = await openDevice(store, schema, ddl);
    const reader = await openDevice(partial, schema, ddl);
    const share = (except?: string) => {
      for (const [key, bytes] of partial.files) store.files.set(key, bytes);
      for (const [key, bytes] of store.files) if (!except || !key.includes(except)) partial.files.set(key, bytes);
    };
    a.at(1, "INSERT INTO books VALUES ('b1', 'x'); INSERT INTO notes VALUES ('n', 'b1', 'base', NULL)");
    await settle(a, c);
    share();
    await reader.engine.sync();
    reader.at(2, "UPDATE notes SET draft_open = 1");
    share();
    await settle(a, c);
    c.at(3, "INSERT INTO books VALUES ('b2', 'y')");
    await c.engine.flush();
    await a.engine.pull();
    a.at(4, "UPDATE notes SET book = 'b2', body = 'a long paragraph'");
    await a.engine.flush();

    share(await c.engine.siteId());
    await reader.engine.sync();
    expect(reader.rows("SELECT * FROM notes")).toEqual([["n", "b2", "a long paragraph", 1]]);
    reader.at(5, "UPDATE notes SET body = 'a long paragraph, typo fixed'");
    await reader.engine.flush();
    share();
    await settle(a, c);
    share();
    await reader.engine.sync();
    for (const device of [a, c, reader]) {
      expect(device.rows("SELECT book, body FROM notes")).toEqual([["b2", "a long paragraph, typo fixed"]]);
      expect(await conflicts(device)).toEqual([]);
    }
    expect(reader.rows("SELECT draft_open FROM notes")).toEqual([[1]]);
  });
});

describe("inserting over a row this device does not show yet", () => {
  const FIRST: Schema = { days: { pk: "day", columns: { body: lww({ preserve: true }), pick: custom((a, b) => (a.writtenAt <= b.writtenAt ? a : b)), opened: counter() } } };
  const STRICT: Schema = { days: { pk: "day", columns: { ...FIRST["days"]!.columns, kind: lww() } } };
  const FIRST_DDL = "CREATE TABLE days (day TEXT PRIMARY KEY, body, pick, opened INTEGER NOT NULL DEFAULT 0)";
  const STRICT_DDL = "CREATE TABLE days (day TEXT PRIMARY KEY, body, pick, opened INTEGER NOT NULL DEFAULT 0, kind TEXT NOT NULL)";

  async function hidden() {
    const store = memoryStore();
    const old = await openDevice(store, FIRST, FIRST_DDL);
    const fresh = await openDevice(store, STRICT, STRICT_DDL);
    old.at(1, "INSERT INTO days VALUES ('mon', 'written on the old app', 'early', 2)");
    await settle(old, fresh);
    expect(fresh.rows("SELECT * FROM days")).toEqual([]);
    return { old, fresh };
  }

  it("merges with it like a concurrent insert, whatever each column's policy", async () => {
    const { old, fresh } = await hidden();
    fresh.at(5, "INSERT INTO days VALUES ('mon', 'typed on the new app', 'late', 3, 'k')");
    await settle(fresh, old);
    for (const device of [old, fresh]) {
      expect(device.rows("SELECT body, pick, opened FROM days")).toEqual([["typed on the new app", "early", 5]]);
      expect(await conflicts(device)).toEqual(["written on the old app"]);
    }
  });

  it("still does when the new row is edited and replaced before the next pull", async () => {
    const { old, fresh } = await hidden();
    fresh.at(5, "INSERT INTO days VALUES ('mon', 'one', 'late', 3, 'k')");
    // The count is shown at once, so what replaces the row replaces all of it.
    expect(fresh.rows("SELECT opened FROM days")).toEqual([[5]]);
    fresh.at(6, "UPDATE days SET body = 'two', pick = 'later', opened = opened + 1");
    fresh.at(7, "INSERT OR REPLACE INTO days VALUES ('mon', 'three', 'latest', 5, 'k')");
    await settle(fresh, old);
    for (const device of [old, fresh]) {
      expect(device.rows("SELECT body, pick, opened FROM days")).toEqual([["three", "early", 5]]);
      expect(await conflicts(device)).toEqual(["written on the old app"]);
    }
    fresh.at(20, "UPDATE days SET pick = 'decided'");
    await settle(fresh, old);
    for (const device of [old, fresh]) expect(device.rows("SELECT pick FROM days")).toEqual([["decided"]]);
  });

  it("shows the row once an upgrade gives the column a default", async () => {
    const { fresh } = await hidden();
    await fresh.upgrade(STRICT, `DROP TABLE days; ${STRICT_DDL.replace("kind TEXT NOT NULL", "kind TEXT NOT NULL DEFAULT 'plain'")}`);
    expect(fresh.rows("SELECT * FROM days")).toEqual([["mon", "written on the old app", "early", 2, "plain"]]);
  });
});
