/** Deletions are forgotten once no device can bring them back, and a device that could is made to start again. */

import { describe, expect, it } from "vitest";
import { copyDataset, counter, custom, enableForgetting, encodeSegment, lww, type BlobStore, type Schema, type SyncOptions, type TestHooks } from "@byob-sync/core";
import { memoryStore, openDevice, settle } from "./devices.ts";

const SCHEMA: Schema = {
  folders: { pk: "id", columns: { name: lww() } },
  notes: {
    pk: "id",
    columns: { folder: lww(), title: lww(), body: lww({ preserve: true }), pick: custom((a, b) => (a.writtenAt <= b.writtenAt ? a : b)), opened: counter() },
    parent: { table: "folders", column: "folder" },
  },
};
const DDL = `CREATE TABLE folders (id TEXT PRIMARY KEY, name);
  CREATE TABLE notes (id TEXT PRIMARY KEY, folder, title, body, pick, opened INTEGER NOT NULL DEFAULT 0, local_only)`;

// In seconds, the unit of `at`. A deletion is forgotten after 2 * (100 + 10) + 10 = 230.
const [EXPIRE, DELAY, WAIT] = [100, 10, 230];
const ms = (seconds: number) => 1_000_000 + seconds * 1000;

type Store = ReturnType<typeof memoryStore>;
type Device = Awaited<ReturnType<typeof openDevice>>;

async function open(store: BlobStore, now = 0, testHooks: TestHooks = {}, more: Partial<SyncOptions> = {}) {
  let time = now;
  const device = await openDevice(store, SCHEMA, DDL, { checkpointEvery: 1, snapshotEvery: 1_000, compactAfterMs: 0, testHooks, clock: { now: () => ms(time) }, ...more });
  const { at: run } = device;
  const at = (seconds: number, sql = "SELECT 1") => { time = seconds; run(seconds, sql); };
  at(now);
  return Object.assign(device, { at });
}

/** Everybody syncs often until `to`, so that nobody expires. */
async function live(from: number, to: number, ...devices: Device[]) {
  for (let now = from; now <= to; now += 20) {
    for (const device of devices) device.at(now, "SELECT 1");
    await settle(...devices);
  }
}

const enable = (store: Store, seconds = 0) =>
  enableForgetting({ store, dataset: "policies", clock: { now: () => ms(seconds) }, expireAfterMs: EXPIRE * 1000, delayMs: DELAY * 1000 });

async function pair() {
  const store = memoryStore();
  const [a, b] = [await open(store), await open(store)];
  a.at(0, "INSERT INTO folders VALUES ('f', 'Folder')");
  await settle(a, b);
  await enable(store);
  return { store, a, b };
}

const cellsOf = (device: Device, pk: string) => Number(device.rows(`SELECT count(*) FROM byob_cells WHERE pk = '${pk}'`)[0]![0]);
const siteOf = (device: Device) => String(device.rows("SELECT site_id FROM byob_site")[0]![0]);
const inStorage = (store: Store, text: string) => [...store.files.values()].some((bytes) => Buffer.from(bytes).includes(text));

describe("forgetting deletions", () => {
  it("goes on after a move to other storage", async () => {
    const { store, a, b } = await pair();
    a.at(1, "INSERT INTO notes (id, title) VALUES ('gone', 'title')");
    await settle(a, b);
    b.at(2, "DELETE FROM notes");
    await live(2, WAIT + 60, a, b);
    const other = memoryStore();
    const report = await copyDataset({ from: store, to: other, dataset: "policies" });
    expect(report).toMatchObject({ copied: store.files.size - 1, damaged: [], unconfirmed: [] });
    expect([...other.files].sort()).toEqual([...store.files].sort());
    expect([...other.files.keys()].some((key) => /-\d{15}\.snap$/.test(key))).toBe(true);
    const c = await open(other, WAIT + 60);
    await settle(c);
    expect(c.rows("SELECT id FROM folders")).toEqual([["f"]]);
    expect(cellsOf(c, "gone")).toBe(0);
  });

  it("is off unless the dataset turns it on", async () => {
    const store = memoryStore();
    const a = await open(store);
    a.at(1, "INSERT INTO notes (id) VALUES ('n')");
    a.at(2, "DELETE FROM notes");
    await live(2, 1_000, a);
    expect(cellsOf(a, "n")).toBeGreaterThan(0);
  });

  it("forgets a deleted row everywhere, also in storage, and only after the wait", async () => {
    const { store, a, b } = await pair();
    a.at(1, "INSERT INTO notes (id, title, body) VALUES ('gone', 'title', 'body')");
    await settle(a, b);
    b.at(2, "DELETE FROM notes");
    await live(2, WAIT, a, b);
    expect([cellsOf(a, "gone"), cellsOf(b, "gone")]).not.toContain(0);
    await live(WAIT + 20, WAIT + 60, a, b);
    expect([cellsOf(a, "gone"), cellsOf(b, "gone")]).toEqual([0, 0]);
    // A checkpoint is written only with something new to send.
    a.at(WAIT + 80, "UPDATE folders SET name = 'a'");
    b.at(WAIT + 80, "INSERT INTO folders VALUES ('g', 'b')");
    await live(WAIT + 80, WAIT + 120, a, b);
    expect(inStorage(store, "gone")).toBe(false);
    const c = await open(store, WAIT + 125);
    await settle(c);
    expect(c.rows("SELECT id, name FROM folders ORDER BY id")).toEqual([["f", "a"], ["g", "b"]]);
    expect(c.rows("SELECT * FROM notes")).toEqual([]);
  });

  it("keeps a deleted row while something depends on it", async () => {
    const { a, b } = await pair();
    a.at(1, "INSERT INTO notes (id, opened) VALUES ('counted', 3)");
    a.at(1, "INSERT INTO notes (id, body) VALUES ('open', 'old')");
    a.at(1, "INSERT INTO notes (id, folder) VALUES ('child', 'f')");
    await settle(a, b);
    a.at(2, "UPDATE notes SET body = 'unseen' WHERE id = 'open'");
    b.at(3, "DELETE FROM notes WHERE id IN ('open', 'counted')");
    b.at(3, "DELETE FROM folders");
    await live(3, WAIT + 60, a, b);
    for (const device of [a, b]) {
      expect(["counted", "open", "f"].map((pk) => cellsOf(device, pk))).not.toContain(0);
      expect(await device.engine.conflicts()).toMatchObject([{ pk: "open", value: "unseen", deleted: true }]);
    }
    // Settled today, however old the text: the other device must still hear of it.
    expect(await a.engine.resolveConflict((await a.engine.conflicts())[0]!)).toBe(true);
    a.at(WAIT + 60, "DELETE FROM notes WHERE id = 'child'");
    await settle(a, b);
    expect(cellsOf(a, "open")).toBeGreaterThan(0);
    expect(await b.engine.conflicts()).toEqual([]);
    await live(WAIT + 80, 2 * WAIT + 120, a, b);
    for (const device of [a, b]) expect(["open", "f", "child"].map((pk) => cellsOf(device, pk))).toEqual([0, 0, 0]);
  });

  /** `gone` was written by a device that never came back, so its file still says that the row exists. */
  async function deadWriter(hooks: TestHooks) {
    const store = memoryStore();
    const [a, dead] = [await open(store, 0, hooks), await open(store)];
    dead.at(0, "INSERT INTO folders VALUES ('gone', 'back again')");
    await settle(dead, a);
    await enable(store);
    a.at(1, "DELETE FROM folders");
    return { store, a, dead: await dead.engine.siteId() };
  }

  for (const refuseNothing of [false, true]) {
    it(`an old file read again ${refuseNothing ? "would bring a forgotten row back if nothing were refused" : "does not bring a forgotten row back"}`, async () => {
      const { a, dead } = await deadWriter({ refuseNothing });
      await live(1, WAIT + 40, a);
      expect(cellsOf(a, "gone")).toBe(0);
      a.database.exec(`DELETE FROM byob_applied WHERE key LIKE '%${dead}%'`);
      await settle(a);
      expect(a.rows("SELECT id FROM folders")).toEqual(refuseNothing ? [["gone"]] : []);
    });
  }

  for (const skipFloor of [false, true]) {
    it(`a new device ${skipFloor ? "would show a forgotten row if no snapshot accounted for it" : "does not show a forgotten row that an old file still holds"}`, async () => {
      const { store, a } = await deadWriter({ skipFloor });
      await live(1, WAIT + 40, a);
      for (const now of [WAIT + 60, WAIT + 80, WAIT + 100]) {
        a.at(now, `INSERT INTO folders VALUES ('new${now}', 'New')`);
        await settle(a);
      }
      const deletions = [...store.files].filter(([key, bytes]) => /(seg|ckpt)$/.test(key) && key.includes(siteOf(a)) && Buffer.from(bytes).includes("gone"));
      expect(deletions).toEqual([]);
      const c = await open(store, WAIT + 100);
      await settle(c);
      expect(c.rows("SELECT id FROM folders WHERE id = 'gone'")).toEqual(skipFloor ? [["gone"]] : []);
    });
  }

  for (const damage of ["loses", "keeps only part of"] as const) {
    it(`a new device does not show a forgotten row after storage ${damage} the snapshot that accounts for it`, async () => {
      const { store, a } = await deadWriter({});
      const put = store.put.bind(store);
      const snapshots = () => [...store.files.keys()].filter((key) => key.endsWith(".snap"));
      if (damage !== "loses") store.put = (key, bytes) => put(key, key.endsWith(".snap") ? bytes.slice(0, 50) : bytes);
      await live(1, WAIT + 40, a);
      expect(snapshots()).toHaveLength(1);
      store.put = put;
      for (const now of [WAIT + 60, WAIT + 80]) {
        a.at(now, `INSERT INTO folders VALUES ('new${now}', 'New')`);
        await settle(a);
      }
      if (damage === "loses") for (const key of snapshots()) store.files.delete(key);
      a.at(WAIT + 100);
      await settle(a);
      const c = await open(store, WAIT + 110);
      await settle(c);
      expect(c.rows("SELECT id FROM folders WHERE id = 'gone'")).toEqual([]);
    });
  }

  it("puts the setting back when storage loses its file, and a device that joins without it still takes over the floor", async () => {
    const { store, a, b } = await pair();
    a.at(1, "INSERT INTO notes (id) VALUES ('gone')");
    await settle(a, b);
    b.at(2, "DELETE FROM notes");
    await live(2, WAIT - 10, a, b);
    await live(WAIT + 10, WAIT + 50, b);
    const key = "byob/v1/policies/dataset.cbor";
    const setting = store.files.get(key)!;
    store.files.delete(key);
    const c = await open(store, WAIT + 55);
    await c.engine.pull();
    // Was not there when the row was forgotten, and writes a checkpoint that still holds it.
    a.at(WAIT + 60, "UPDATE folders SET name = 'later'");
    await settle(a, c);
    expect(store.files.get(key)).toEqual(setting);
    for (const device of [a, b, c]) expect(device.rows("SELECT id FROM notes")).toEqual([]);
  });

  it("does not bring back rows of a table that was not registered when the device started again", async () => {
    const { store, a, b } = await pair();
    a.at(1, "INSERT INTO notes (id, title) VALUES ('gone', 'x'), ('kept', 'x')");
    await settle(a, b);
    b.at(1, "UPDATE notes SET local_only = 'mine'");
    await b.upgrade({ folders: SCHEMA["folders"]! });
    a.at(2, "DELETE FROM notes WHERE id = 'gone'");
    a.at(2, "UPDATE notes SET title = 'newer'");
    await live(2, WAIT + 60, a);
    b.at(WAIT + 61);
    expect((await b.engine.sync()).pull.restarted).toBeDefined();
    b.at(WAIT + 62, "INSERT INTO notes (id, title) VALUES ('meanwhile', 'x')");
    await b.upgrade(SCHEMA);
    await settle(b, a);
    expect(b.rows("SELECT id, title, local_only FROM notes ORDER BY id")).toEqual([["kept", "newer", "mine"], ["meanwhile", "x", null]]);
    expect(a.rows("SELECT id, title FROM notes ORDER BY id")).toEqual([["kept", "newer"], ["meanwhile", "x"]]);
    expect(store.files.size).toBeGreaterThan(0);
  });

  it("keeps a parent that a concurrent write to its deleted child may still need", async () => {
    const { store, a, b } = await pair();
    a.at(1, "INSERT INTO notes (id, folder, title) VALUES ('c', 'f', 'x')");
    await settle(a, b);
    a.at(2, "DELETE FROM folders");
    await live(2, WAIT + 40, a, b);
    a.at(WAIT + 50, "DELETE FROM notes");
    b.at(WAIT + 51, "INSERT OR REPLACE INTO notes (id, folder, title) VALUES ('c', 'f', 'again')");
    await a.engine.sync();
    await live(WAIT + 60, WAIT + 100, b, a);
    const c = await open(store, WAIT + 100);
    await settle(c);
    for (const device of [a, b, c]) expect(device.rows("SELECT id, title FROM notes")).toEqual([["c", "again"]]);
  });

  it("does not make a device start again that syncs all the time", async () => {
    const store = memoryStore();
    const [a, reader] = [await open(store, 0, {}, { maxSegmentBytes: 2_048 }), await open(store)];
    a.at(0, "INSERT INTO folders VALUES ('f', 'Folder')");
    await settle(a, reader);
    await enable(store);
    // A row too large to send, a file nobody can open, and one that is damaged where it says its version.
    a.at(1, `INSERT INTO notes (id, title) VALUES ('big', '${"x".repeat(3_000)}')`);
    const site = "ab".repeat(16);
    const sealed = encodeSegment({ dataset: "policies", site, seq: 1, cells: [] }, { keyring: { current: "k", keys: { k: new Uint8Array(32) } }, random: { bytes: (length) => new Uint8Array(length) } });
    const damaged = encodeSegment({ dataset: "policies", site, seq: 2, cells: [] });
    damaged.bytes[5] = 9;
    for (const { name, bytes } of [sealed, damaged]) store.files.set(`byob/v1/policies/sites/${site}/seg/${name}`, bytes);
    for (let now = 1; now < 3 * EXPIRE; now += 9) {
      a.at(now);
      reader.at(now);
      expect((await a.engine.sync()).pull.restarted).toBeUndefined();
      expect((await reader.engine.pull()).restarted).toBeUndefined();
    }
    expect(a.rows("SELECT id FROM notes")).toEqual([["big"]]);
  });

  it("takes conflicts settled by an earlier version of the app for settled now", async () => {
    const { a, b } = await pair();
    a.at(1, "INSERT INTO notes (id, body) VALUES ('n', 'old')");
    await settle(a, b);
    a.at(2, "UPDATE notes SET body = 'unseen'");
    b.at(3, "DELETE FROM notes");
    await settle(a, b);
    a.at(5);
    expect(await a.engine.resolveConflict((await a.engine.conflicts())[0]!)).toBe(true);
    a.database.exec("DROP TRIGGER byob_settled_insert; DROP TRIGGER byob_settled_update; DROP TABLE byob_settled");
    await a.upgrade(SCHEMA);
    expect(a.rows("SELECT pk, at FROM byob_settled")).toEqual([["n", ms(5)]]);
  });

  it("a device that was away too long starts again, and keeps what it never sent for review", async () => {
    const { a, b } = await pair();
    a.at(1, `INSERT INTO notes (id, title, opened) VALUES ('kept', 'one', 1), ('gone', 'x', 0), ('doomed', 'x', 0)`);
    await settle(a, b);
    b.at(2, "UPDATE notes SET local_only = 'mine'");
    b.at(2, "UPDATE notes SET title = 'unsent', opened = opened + 5 WHERE id = 'kept'");
    b.at(2, "UPDATE notes SET body = 'unsent body' WHERE id = 'gone'");
    b.at(2, "DELETE FROM notes WHERE id = 'doomed'");
    b.at(2, "INSERT INTO notes (id, title) VALUES ('new', 'unsent row')");
    a.at(3, "DELETE FROM notes WHERE id = 'gone'");
    a.at(3, "UPDATE notes SET title = 'two', opened = opened + 1 WHERE id = 'kept'");
    await live(3, WAIT + 60, a);
    expect(cellsOf(a, "gone")).toBe(0);

    b.at(WAIT + 61);
    const before = await b.engine.siteId();
    const { pull } = await b.engine.sync();
    expect(pull.restarted).toEqual({ unsent: (await b.engine.conflicts()).length });
    expect(await b.engine.siteId()).not.toBe(before);
    await settle(a, b);
    const rows = "SELECT id, title, opened FROM notes ORDER BY id";
    expect(b.rows(rows)).toEqual([["doomed", "x", 0], ["kept", "two", 2]]);
    expect(a.rows(rows)).toEqual(b.rows(rows));
    expect(b.rows("SELECT local_only FROM notes WHERE id = 'kept'")).toEqual([["mine"]]);
    expect(await a.engine.conflicts()).toEqual([]);

    const unsent = await b.engine.conflicts();
    expect(unsent).toEqual(expect.arrayContaining([
      expect.objectContaining({ pk: "kept", column: "title", value: "unsent", current: "two", unsent: "value", deleted: false }),
      expect.objectContaining({ pk: "kept", column: "opened", value: 5n, unsent: "added" }),
      expect.objectContaining({ pk: "gone", column: "body", value: "unsent body", unsent: "value", deleted: true }),
      expect.objectContaining({ pk: "new", column: "title", value: "unsent row", unsent: "value", deleted: true }),
      expect.objectContaining({ pk: "doomed", column: "-", value: null, unsent: "deleted", deleted: false }),
    ]));
    for (const conflict of unsent) expect(await b.engine.resolveConflict(conflict)).toBe(true);
    expect(await b.engine.conflicts()).toEqual([]);
    expect((await b.engine.sync()).pull.restarted).toBeUndefined();
  });

  it("flush alone does not send what an expired device holds", async () => {
    const { a, b } = await pair();
    b.at(1, "INSERT INTO notes (id, title) VALUES ('late', 'unsent')");
    await live(1, WAIT, a);
    b.at(WAIT);
    await b.engine.flush();
    await settle(a);
    expect(a.rows("SELECT * FROM notes")).toEqual([]);
    expect(await b.engine.conflicts()).toMatchObject([{ pk: "late", value: "unsent" }]);
  });

  it("changes nothing when an expired device finds storage empty or incomplete", async () => {
    const { store, a, b } = await pair();
    b.at(1, "INSERT INTO notes (id, title) VALUES ('late', 'unsent')");
    await live(1, WAIT, a);
    b.at(WAIT);
    const files = new Map(store.files);
    const intact = () => {
      expect(b.rows("SELECT id, title FROM notes")).toEqual([["late", "unsent"]]);
      expect(b.rows("SELECT name FROM folders")).toEqual([["Folder"]]);
    };
    for (const key of [...store.files.keys()]) if (key.includes("/sites/")) store.files.delete(key);
    await expect(b.engine.sync()).rejects.toMatchObject({ code: "BYOB_NOT_READY" });
    intact();
    for (const [key, bytes] of files) store.files.set(key, key.includes("/sites/") ? bytes.slice(0, 40) : bytes);
    await expect(b.engine.sync()).rejects.toMatchObject({ code: "BYOB_NOT_READY" });
    intact();
    expect([...store.files.keys()].sort()).toEqual([...files.keys()].sort());
    for (const [key, bytes] of files) store.files.set(key, bytes);
    expect((await b.engine.sync()).pull.restarted).toEqual({ unsent: 1 });
  });

  it("a device used for long before it had storage loses nothing when it joins", async () => {
    const { store, a, b } = await pair();
    await live(0, WAIT + 100, a, b);
    const c = await open(store);
    c.at(1, "INSERT INTO notes (id, title, body, opened) VALUES ('diary', 'old', 'text', 4)");
    c.at(2, "UPDATE notes SET body = 'later text'");
    c.at(WAIT + 100);
    await settle(c, a, b);
    for (const device of [a, b, c]) {
      expect(device.rows("SELECT id, title, body, opened FROM notes")).toEqual([["diary", "old", "later text", 4]]);
      expect(await device.engine.conflicts()).toEqual([]);
    }
  });

  it("a device that first synced with empty storage is not locked out when it returns", async () => {
    const store = memoryStore();
    const [a, b] = [await open(store), await open(store)];
    a.at(0, "INSERT INTO folders VALUES ('f', 'Folder')");
    await settle(a);
    await enable(store);
    const files = new Map(store.files);
    for (const key of files.keys()) if (key.includes("/sites/")) store.files.delete(key);
    await settle(b);
    for (const [key, bytes] of files) store.files.set(key, bytes);
    b.at(1, "INSERT INTO notes (id, title) VALUES ('n', 'kept')");
    b.at(WAIT + 50);
    expect((await b.engine.sync()).pull.restarted).toBeUndefined();
    const c = await open(store, WAIT + 50);
    await settle(c);
    expect(c.rows("SELECT id, title FROM notes")).toEqual([["n", "kept"]]);
    expect(b.rows("SELECT id FROM folders")).toEqual([["f"]]);
  });

  it("stays on when storage loses the setting, and cannot be changed", async () => {
    const { store, a, b } = await pair();
    await settle(a, b);
    const key = "byob/v1/policies/dataset.cbor";
    const setting = store.files.get(key)!;
    const fresh = memoryStore();
    await settle(await open(fresh));
    const other = await open(fresh);
    other.at(1, "INSERT INTO folders VALUES ('x', 'x')");
    await settle(other);
    store.files.set(key, fresh.files.get(key)!);
    await settle(a);
    expect(store.files.get(key)).toEqual(setting);
    const again = await enableForgetting({ store, dataset: "policies", clock: { now: () => ms(50) }, expireAfterMs: 1 });
    expect(again).toEqual({ expireAfterMs: EXPIRE * 1000, delayMs: DELAY * 1000, since: ms(0) });
  });
});
