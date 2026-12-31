import { describe, expect, it } from "vitest";
import { encodeSegment, lww, type Schema, type SqlValue } from "@deaddrop-sync/core";
import { restoreDatabase, snapshotDatabase } from "@deaddrop-sync/sim";
import { memoryStore, openDevice, settle } from "./devices.ts";

const SCHEMA: Schema = { notes: { pk: "id", columns: { title: lww(), body: lww({ preserve: true }) } } };
const DDL = "CREATE TABLE notes (id TEXT PRIMARY KEY, title, body)";

async function pair() {
  const store = memoryStore();
  const a = await openDevice(store, SCHEMA, DDL);
  const b = await openDevice(store, SCHEMA, DDL);
  a.at(1, "INSERT INTO notes VALUES ('n', 't', 'base')");
  await settle(a, b);
  return { store, a, b };
}
const values = async (device: Awaited<ReturnType<typeof openDevice>>) => (await device.engine.conflicts()).map((conflict) => conflict.value);

describe("lww({ preserve: true })", () => {
  it("keeps the losing text of a concurrent edit on every device, including one that joins later", async () => {
    const { store, a, b } = await pair();
    a.at(10, "UPDATE notes SET body = 'from a'");
    b.at(20, "UPDATE notes SET body = 'from b'");
    await settle(a, b);
    const late = await openDevice(store, SCHEMA, DDL);
    await settle(late);
    for (const device of [a, b, late]) {
      expect(device.rows("SELECT body FROM notes")).toEqual([["from b"]]);
      expect(await device.engine.conflicts()).toMatchObject([
        { table: "notes", pk: "n", column: "body", value: "from a", current: "from b", deleted: false, writtenAt: 1_010_000 },
      ]);
    }
  });

  it("does not call sequential edits a conflict, on one device or across devices", async () => {
    const { store, a, b } = await pair();
    for (let n = 2; n < 6; n += 1) {
      a.at(n * 10, `UPDATE notes SET body = 'a${n}'`);
      await a.engine.flush();
    }
    await settle(a, b);
    b.at(100, "UPDATE notes SET body = 'b after a'");
    await settle(a, b);
    const late = await openDevice(store, SCHEMA, DDL);
    await settle(late);
    for (const device of [a, b, late]) expect(await values(device)).toEqual([]);
  });

  it("reports only the newest text of a device that kept editing without seeing the other edit", async () => {
    const { a, b } = await pair();
    a.at(10, "UPDATE notes SET body = 'a1'");
    await a.engine.flush();
    b.at(50, "UPDATE notes SET body = 'b'");
    await b.engine.sync();
    a.at(20, "UPDATE notes SET body = 'a2'");
    await a.engine.flush();
    await settle(a, b);
    expect(await values(a)).toEqual(["a2"]);
    expect(await values(b)).toEqual(["a2"]);
  });

  it("does not hide a concurrent edit stamped earlier than an edit that replaced its predecessor", async () => {
    const { a, b } = await pair();
    a.at(10, "UPDATE notes SET body = 'a1'");
    await settle(a, b);
    b.at(50, "UPDATE notes SET body = 'b over a1'");
    a.at(20, "UPDATE notes SET body = 'a2, unaware of b'");
    await settle(a, b);
    expect(await values(a)).toEqual(["a2, unaware of b"]);
    expect(await values(b)).toEqual(["a2, unaware of b"]);
  });

  it("keeps an unreviewed conflict when its author writes again and compacts", async () => {
    const store = memoryStore();
    const options = { checkpointEvery: 1, compactAfterMs: 0, clock: { now: () => 5 } };
    const a = await openDevice(store, SCHEMA, DDL, options);
    const b = await openDevice(store, SCHEMA, DDL, options);
    a.at(1, "INSERT INTO notes VALUES ('n', 't', 'base')");
    await settle(a, b);
    a.at(10, "UPDATE notes SET body = 'from a'");
    b.at(20, "UPDATE notes SET body = 'from b'");
    await settle(a, b);
    a.at(30, "UPDATE notes SET body = 'a over b'");
    await settle(a, b);
    const late = await openDevice(store, SCHEMA, DDL);
    await settle(late);
    for (const device of [a, b, late]) expect(await values(device)).toEqual(["from a"]);
  });

  it("clears a conflict everywhere once resolved on one device", async () => {
    const { a, b } = await pair();
    a.at(10, "UPDATE notes SET body = 'from a'");
    b.at(20, "UPDATE notes SET body = 'from b'");
    await settle(a, b);
    const [conflict] = await b.engine.conflicts();
    expect(await b.engine.resolveConflict(conflict!)).toBe(true);
    expect(await b.engine.resolveConflict(conflict!)).toBe(false);
    await settle(b, a);
    expect(await values(a)).toEqual([]);
    expect(await values(b)).toEqual([]);
  });

  it("ignores losers equal to the winner, lists equal losers once, and ignores NULL", async () => {
    const { store, a, b } = await pair();
    const c = await openDevice(store, SCHEMA, DDL);
    const d = await openDevice(store, SCHEMA, DDL);
    await settle(c, d);
    a.at(10, "UPDATE notes SET body = 'same'");
    b.at(11, "UPDATE notes SET body = 'same'");
    c.at(12, "UPDATE notes SET body = NULL");
    d.at(20, "UPDATE notes SET body = 'winner'");
    await settle(a, b, c, d);
    expect(await values(d)).toEqual(["same"]);
    const [conflict] = await d.engine.conflicts();
    await d.engine.resolveConflict(conflict!);
    await settle(a, b, c, d);
    expect(await values(a)).toEqual([]);

    a.at(30, "UPDATE notes SET body = 'agreed'");
    b.at(31, "UPDATE notes SET body = 'agreed'");
    await settle(a, b, c, d);
    expect(await values(a)).toEqual([]);
    // Editing the agreed text further must not bring the equal loser back.
    b.at(40, "UPDATE notes SET body = 'agreed and extended'");
    await settle(a, b, c, d);
    expect(await values(a)).toEqual([]);
  });

  it("deletion wins over a concurrent edit, and the text is kept for review", async () => {
    const { a, b } = await pair();
    a.at(10, "UPDATE notes SET body = 'still writing'");
    b.at(5, "DELETE FROM notes");
    await settle(a, b);
    for (const device of [a, b]) {
      expect(device.rows("SELECT * FROM notes")).toEqual([]);
      expect(await device.engine.conflicts()).toMatchObject([{ value: "still writing", current: null, deleted: true }]);
    }
    const [conflict] = await a.engine.conflicts();
    expect(await a.engine.resolveConflict(conflict!)).toBe(true);
    await settle(a, b);
    expect(await values(b)).toEqual([]);
  });

  it("deleting text you have seen is not a conflict", async () => {
    const { a, b } = await pair();
    b.at(10, "DELETE FROM notes");
    await settle(a, b);
    expect(await values(a)).toEqual([]);
    a.at(20, "INSERT INTO notes VALUES ('n', 't', 'again')");
    await settle(a, b);
    expect(b.rows("SELECT body FROM notes")).toEqual([["again"]]);
    expect(await values(b)).toEqual([]);
  });

  it("inserting a deleted row again keeps text its author never saw deleted", async () => {
    const { a, b } = await pair();
    a.at(10, "UPDATE notes SET body = 'still writing'");
    b.at(5, "DELETE FROM notes");
    await settle(a, b);
    a.at(20, "INSERT INTO notes VALUES ('n', 't', 'fresh start')");
    await settle(a, b);
    a.at(30, "UPDATE notes SET body = 'fresh start, continued'");
    await settle(a, b);
    for (const device of [a, b]) expect(await values(device)).toEqual(["still writing"]);
  });

  it("INSERT OR REPLACE over a visible row is an edit, not a conflict", async () => {
    const { a, b } = await pair();
    b.at(10, "INSERT OR REPLACE INTO notes VALUES ('n', 't', 'replaced')");
    await settle(a, b);
    expect(a.rows("SELECT body FROM notes")).toEqual([["replaced"]]);
    expect(await values(a)).toEqual([]);
  });

  it("replacing a cleared text settles the older text of the same author for devices that never saw it cleared", async () => {
    const store = memoryStore();
    const options = { checkpointEvery: 1, compactAfterMs: 0, clock: { now: () => 5 } };
    const a = await openDevice(store, SCHEMA, DDL, options);
    const b = await openDevice(store, SCHEMA, DDL, options);
    const c = await openDevice(store, SCHEMA, DDL, options);
    a.at(1, "INSERT INTO notes VALUES ('n', 't', 'draft')");
    await settle(a, b);
    c.at(2, "INSERT INTO notes VALUES ('n', 't', 'from c')");
    await c.engine.pull();
    expect(await values(c)).toEqual(["draft"]);
    a.at(3, "UPDATE notes SET body = NULL");
    await a.engine.flush();
    await b.engine.pull();
    b.at(4, "UPDATE notes SET body = 'b'");
    await b.engine.flush();
    await a.engine.pull();
    a.at(5, "UPDATE notes SET body = 'a again'");
    await a.engine.flush();
    await settle(c, a, b);
    for (const device of [a, b, c]) expect(await values(device)).toEqual(["from c"]);
  });

  it("a restored copy keeps unseen text when it inserts the deleted row again before taking its new site id", async () => {
    const { store, a, b } = await pair();
    a.at(10, "UPDATE notes SET body = 'still writing'");
    b.at(5, "DELETE FROM notes");
    await settle(a, b);
    const backup = snapshotDatabase(a.database);
    a.at(20, "INSERT INTO notes VALUES ('other', 't', 'x')");
    await a.engine.flush();
    const restored = await openDevice(store, SCHEMA, "", {}, restoreDatabase(backup));
    restored.at(30, "INSERT INTO notes VALUES ('n', 't', 'fresh start')");
    await settle(restored, a, b);
    for (const device of [restored, a, b]) expect(await values(device)).toEqual(["still writing"]);
  });

  it("a restored copy that edits its own text further makes no conflict", async () => {
    const { store, a, b } = await pair();
    a.at(10, "UPDATE notes SET body = 'draft'");
    await settle(a, b);
    const backup = snapshotDatabase(a.database);
    a.at(20, "INSERT INTO notes VALUES ('other', 't', 'x')");
    await a.engine.flush();
    const restored = await openDevice(store, SCHEMA, "", {}, restoreDatabase(backup));
    restored.at(30, "UPDATE notes SET body = 'draft, continued' WHERE id = 'n'");
    await settle(restored, a, b);
    for (const device of [restored, a, b]) expect(await values(device)).toEqual([]);
  });

  it("a copy restored twice agrees on two texts written at the same time, whatever its new site ids", async () => {
    const siteIds = (byte: number) => ({ random: { bytes: (length: number) => new Uint8Array(length).fill(byte) } });
    const store = memoryStore();
    const a = await openDevice(store, SCHEMA, DDL, siteIds(0xaa));
    const b = await openDevice(store, SCHEMA, DDL, siteIds(0xbb));
    a.at(1, "INSERT INTO notes VALUES ('n', 't', 'base')");
    await settle(a, b);
    a.at(10, "UPDATE notes SET body = 'from a'");
    b.at(10, "UPDATE notes SET body = 'from b'");
    const first = snapshotDatabase(a.database);
    await settle(a, b);

    // Under this id its text wins. It publishes another row, but not yet that text.
    const once = await openDevice(store, SCHEMA, "", { ...siteIds(0xcc), maxCellsPerSegment: 1 }, restoreDatabase(first));
    await once.engine.pull();
    const second = snapshotDatabase(once.database);
    once.at(20, "INSERT INTO notes VALUES ('a', 't', 'x')");
    await once.engine.flush();

    // Under this one it loses.
    const twice = await openDevice(store, SCHEMA, "", siteIds(0x11), restoreDatabase(second));
    await settle(twice, a, b);
    for (const device of [a, b, twice]) expect(device.rows("SELECT body FROM notes WHERE id = 'n'")).toEqual([["from b"]]);
  });

  it("a restored copy's unpublished text does not beat text written after it", async () => {
    const { store, a, b } = await pair();
    a.at(10, "UPDATE notes SET body = 'pending', title = 'pending title'");
    const backup = snapshotDatabase(a.database);
    b.at(100, "UPDATE notes SET body = 'newest', title = 'newest title'");
    await settle(b);
    a.at(110, "INSERT INTO notes VALUES ('other', 't', 'x')");
    await a.engine.flush();
    const restored = await openDevice(store, SCHEMA, "", {}, restoreDatabase(backup));
    restored.at(1000, "");
    await settle(restored, a, b);
    for (const device of [restored, a, b]) {
      expect(device.rows("SELECT title, body FROM notes WHERE id = 'n'")).toEqual([["newest title", "newest"]]);
      expect(await values(device)).toEqual(["pending"]);
    }
  });

  it("a file whose run is not an integer is unreadable, and stops nothing else", async () => {
    const { store, a, b } = await pair();
    const site = "f".repeat(32);
    [1n, 1n << 61n].forEach((hlc, index) => ([null, "x"] as SqlValue[]).forEach((run, offset) => {
      const file = encodeSegment({ dataset: "policies", site, seq: 1 + index * 2 + offset, cells: [
        { table: "notes", pk: "n", column: "body", hlc, site, value: "forged" },
        { table: "notes", pk: "n", column: "body^", hlc, site, value: run },
      ] });
      store.files.set(`deaddrop/v1/policies/sites/${site}/seg/${file.name}`, file.bytes);
    }));
    a.at(5, "UPDATE notes SET body = 'later'");
    await a.engine.flush();
    expect((await b.engine.sync()).pull).toMatchObject({ unreadable: 4, applied: 1 });
    expect(b.rows("SELECT body FROM notes")).toEqual([["later"]]);
  });
});

describe("overlapping calls", () => {
  it("settles a conflict at any moment of a running sync, and queues overlapping syncs", async () => {
    const store = memoryStore();
    const schema: Schema = { t: { pk: "id", columns: { v: lww({ preserve: true }) } } };
    const ddl = "CREATE TABLE t (id TEXT PRIMARY KEY, v)";
    const a = await openDevice(store, schema, ddl);
    const b = await openDevice(store, schema, ddl);
    for (let key = 0; key < 20; key += 1) {
      a.at(1, `INSERT INTO t VALUES ('k${key}', 'lost ${key}')`);
      b.at(2, `INSERT INTO t VALUES ('k${key}', 'kept')`);
    }
    await settle(a, b);
    const conflicts = await a.engine.conflicts();
    expect(conflicts).toHaveLength(20);
    a.at(3, "INSERT INTO t VALUES ('new', 1)");
    const syncs = Promise.all([a.engine.sync(), a.engine.pull(), a.engine.flush(), a.engine.sync()]);
    for (const conflict of conflicts) expect(await a.engine.resolveConflict(conflict)).toBe(true);
    await syncs;
    await settle(a, b);
    for (const device of [a, b]) {
      expect(await device.engine.conflicts()).toEqual([]);
      expect(device.rows("SELECT count(*) FROM t")).toEqual([[21]]);
    }
  });
});
