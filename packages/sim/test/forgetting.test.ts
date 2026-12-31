/** Deletions are forgotten once no device can bring them back, and a device that could is made to start again. */

import { describe, expect, it } from "vitest";
import { copyDataset, counter, custom, enableForgetting, encodeSegment, lww, type BlobStore, type Schema, type SyncOptions, type TestHooks } from "@deaddrop-sync/core";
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

const cellsOf = (device: Device, pk: string) => Number(device.rows(`SELECT count(*) FROM deaddrop_cells WHERE pk = '${pk}'`)[0]![0]);
const siteOf = (device: Device) => String(device.rows("SELECT site_id FROM deaddrop_site")[0]![0]);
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
      a.database.exec(`DELETE FROM deaddrop_applied WHERE key LIKE '%${dead}%'`);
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
      expect(snapshots().length).toBeGreaterThan(0);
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
    const key = "deaddrop/v1/policies/dataset.cbor";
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
    for (const { name, bytes } of [sealed, damaged]) store.files.set(`deaddrop/v1/policies/sites/${site}/seg/${name}`, bytes);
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
    a.database.exec("DROP TRIGGER deaddrop_settled_insert; DROP TRIGGER deaddrop_settled_update; DROP TABLE deaddrop_settled");
    await a.upgrade(SCHEMA);
    expect(a.rows("SELECT pk, at FROM deaddrop_settled")).toEqual([["n", ms(5)]]);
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
    await expect(b.engine.sync()).rejects.toMatchObject({ code: "DEADDROP_NOT_READY" });
    intact();
    for (const [key, bytes] of files) store.files.set(key, key.includes("/sites/") ? bytes.slice(0, 40) : bytes);
    await expect(b.engine.sync()).rejects.toMatchObject({ code: "DEADDROP_NOT_READY" });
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
    const key = "deaddrop/v1/policies/dataset.cbor";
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

  const MARKER = "deaddrop/v1/policies/dataset.cbor";

  for (const damage of ["is gone", "reads partly"] as const) {
    it(`a new device with rows of its own waits while dataset.cbor ${damage}, and then loses nothing`, async () => {
      const { store, a, b } = await pair();
      await live(0, WAIT + 40, a, b);
      const c = await open(store);
      c.at(1, "INSERT INTO notes (id, title, local_only) VALUES ('diary', 'old', 'mine')");
      const marker = store.files.get(MARKER)!;
      if (damage === "is gone") store.files.delete(MARKER);
      else store.files.set(MARKER, marker.slice(0, 10));
      c.at(WAIT + 50);
      await expect(c.engine.sync()).rejects.toMatchObject({ code: "DEADDROP_NOT_READY" });
      await expect(c.engine.flush()).rejects.toMatchObject({ code: "DEADDROP_NOT_READY" });
      store.files.set(MARKER, marker);
      expect((await c.engine.sync()).pull.restarted).toBeUndefined();
      await live(WAIT + 60, WAIT + 100, a, b, c);
      for (const device of [a, b]) expect(device.rows("SELECT id, title FROM notes")).toEqual([["diary", "old"]]);
      expect(c.rows("SELECT id, title, local_only FROM notes")).toEqual([["diary", "old", "mine"]]);
    });
  }

  it("waits again when dataset.cbor is gone a second time", async () => {
    const { store } = await pair();
    const marker = store.files.get(MARKER)!;
    const c = await open(store);
    c.at(1, "INSERT INTO notes (id, title) VALUES ('diary', 'old')");
    store.files.delete(MARKER);
    await expect(c.engine.sync()).rejects.toMatchObject({ code: "DEADDROP_NOT_READY" });
    // It is back, but the sync does not get further than that.
    store.files.set(MARKER, marker.slice(0, 10));
    await expect(c.engine.sync()).rejects.toMatchObject({ code: "DEADDROP_NOT_READY" });
    store.files.delete(MARKER);
    c.at(8 * 86_400);
    await expect(c.engine.sync()).rejects.toMatchObject({ code: "DEADDROP_NOT_READY" });
    // Or it was back while the device did not look.
    c.at(40 * 86_400);
    await expect(c.engine.sync()).rejects.toMatchObject({ code: "DEADDROP_NOT_READY" });
  });

  it("does not wait forever for it either if it syncs only once a month", async () => {
    const { store } = await pair();
    store.files.delete(MARKER);
    const c = await open(store);
    c.at(1, "INSERT INTO notes (id, title) VALUES ('diary', 'old')");
    for (const day of [1, 31]) {
      c.at(day * 86_400);
      await expect(c.engine.sync()).rejects.toMatchObject({ code: "DEADDROP_NOT_READY" });
    }
    c.at(61 * 86_400);
    await settle(c);
    expect(c.rows("SELECT id FROM notes UNION SELECT id FROM folders ORDER BY 1")).toEqual([["diary"], ["f"]]);
  });

  it("does not wait forever for a dataset.cbor that nobody puts back", async () => {
    const { store } = await pair();
    store.files.delete(MARKER);
    const c = await open(store);
    c.at(1, "INSERT INTO notes (id, title) VALUES ('diary', 'old')");
    await expect(c.engine.sync()).rejects.toMatchObject({ code: "DEADDROP_NOT_READY" });
    c.at(8 * 86_400);
    await settle(c);
    expect(c.rows("SELECT id FROM notes UNION SELECT id FROM folders ORDER BY 1")).toEqual([["diary"], ["f"]]);
    expect(store.files.has(MARKER)).toBe(true);
  });

  it("a device that was away since before it was turned on does not pass for up to date while dataset.cbor is gone", async () => {
    const store = memoryStore();
    const [a, b] = [await open(store), await open(store)];
    a.at(0, "INSERT INTO notes (id, title) VALUES ('gone', 'title')");
    await settle(a, b);
    await enable(store);
    a.at(1, "DELETE FROM notes");
    const late = 8 * 86_400;
    // Only a goes on, without a pause it would notice.
    a.database.exec(`UPDATE deaddrop_life SET synced_at = ${ms(late - 20)}`);
    await live(late, late + 2 * WAIT, a);
    expect(cellsOf(a, "gone")).toBe(0);
    const marker = store.files.get(MARKER)!;
    store.files.delete(MARKER);
    b.at(late + 2 * WAIT);
    await expect(b.engine.pull()).rejects.toMatchObject({ code: "DEADDROP_NOT_READY" });
    store.files.set(MARKER, marker);
    expect((await b.engine.sync()).pull.restarted).toEqual({ unsent: 0 });
    expect(b.rows("SELECT id FROM notes")).toEqual([]);
  });

  it("sends a row that was too large, once it is small enough, also to devices that refuse old changes", async () => {
    const { store, b } = await pair();
    const a = await open(store, 0, {}, { maxSegmentBytes: 2_048 });
    await a.engine.sync();
    const long = "x".repeat(3_000);
    a.at(1, `INSERT INTO notes (id, title, body, opened) VALUES ('big', 'keep me', '${long}', 2)`);
    a.at(1, `INSERT INTO notes (id, title) VALUES ('dropped', 'title')`);
    await settle(a, b);
    a.at(2, `UPDATE notes SET title = 'later', body = '${long}' WHERE id = 'dropped'`);
    a.at(3, "DELETE FROM notes WHERE id = 'dropped'");
    await live(4, 2 * WAIT, a, b);
    expect(b.rows("SELECT id FROM notes")).toEqual([["dropped"]]);
    a.at(2 * WAIT + 1, "UPDATE notes SET body = 'short'");
    await a.upgrade(SCHEMA);
    const bigger = await openDevice(store, SCHEMA, "", { checkpointEvery: 1, snapshotEvery: 1_000, compactAfterMs: 0 }, a.database);
    for (let round = 0; round < 2; round += 1) { await bigger.engine.sync(); await b.engine.sync(); }
    const c = await open(store, 2 * WAIT + 20);
    await settle(c, b);
    for (const device of [a, b, c]) {
      expect(device.rows("SELECT id, title, body, opened FROM notes")).toEqual([["big", "keep me", "short", 2]]);
      expect(await device.engine.conflicts()).toEqual([]);
    }
  });

  for (const settled of [false, true]) {
    it(`agrees on a row that was too large while others wrote it too${settled ? ", and settled the conflict" : ""}`, async () => {
      const oldest: Schema = { ...SCHEMA, notes: { ...SCHEMA["notes"]!, columns: { ...SCHEMA["notes"]!.columns, pick: custom((x) => x) } } };
      const { store, b } = await pair();
      const a = await open(store, 0, {}, { maxSegmentBytes: 2_048 });
      for (const device of [a, b]) await device.upgrade(oldest);
      a.at(1, "INSERT INTO notes (id, title, body, pick) VALUES ('n', 'title', 'first', 'first')");
      await settle(a, b);
      a.at(2, `UPDATE notes SET pick = 'from a', body = 'text of a'`);
      a.at(3, `UPDATE notes SET title = '${"x".repeat(3_000)}'`);
      b.at(4, "UPDATE notes SET pick = 'from b', body = 'text of b'");
      await live(5, 2 * WAIT, a, b);
      expect(b.rows("SELECT title, body, pick FROM notes")).toEqual([["title", "text of b", "from b"]]);
      if (settled) for (const conflict of await a.engine.conflicts()) await a.engine.resolveConflict(conflict);
      a.at(2 * WAIT + 1, "UPDATE notes SET title = 'short'");
      const c = await open(store, 2 * WAIT + 1);
      await c.upgrade(oldest);
      await settle(a, b, c);
      const [shown] = a.rows("SELECT title, body, pick FROM notes");
      for (const device of [a, b, c]) {
        expect(device.rows("SELECT title, body, pick FROM notes")).toEqual([shown]);
        expect((await device.engine.conflicts()).map((conflict) => conflict.value)).toEqual(settled ? [] : ["text of a"]);
      }
      expect(shown![0]).toBe("short");
    });
  }

  it("does not let a row that was too large bring back a value of another device that was replaced since", async () => {
    const store = memoryStore();
    const [a, b, c] = [await open(store, 0, {}, { maxSegmentBytes: 2_048 }), await open(store), await open(store)];
    a.at(0, "INSERT INTO notes (id, title, body) VALUES ('n', 'first', 'short')");
    await settle(a, b, c);
    await enable(store);
    await live(1, 40, a, b, c);
    a.at(41, `UPDATE notes SET title = 'from a', body = '${"x".repeat(3_000)}'`);
    b.at(42, "UPDATE notes SET title = 'from b'");
    await b.engine.sync();
    await live(60, 80, a, b, c);
    // Not sent until later, but in time.
    c.at(82, "UPDATE notes SET title = 'newest'");
    await live(100, 160, a, b);
    a.at(195);
    await a.engine.sync();
    c.at(178);
    expect((await c.engine.sync()).pull.restarted).toBeUndefined();
    a.at(199, "UPDATE notes SET body = 'short'");
    // Alone, a flush must see what others wrote first.
    await a.engine.flush();
    for (const device of [a, b, c]) device.at(200);
    await settle(a, b, c);
    const fresh = await open(store, 205);
    await settle(fresh);
    for (const device of [a, b, c, fresh]) expect(device.rows("SELECT title, body FROM notes")).toEqual([["newest", "short"]]);
  });

  it("nor one that it cannot read yet", async () => {
    const store = memoryStore();
    const [a, b] = [await open(store, 0, {}, { maxSegmentBytes: 2_048 }), await open(store)];
    a.at(0, "INSERT INTO notes (id, title, body) VALUES ('n', 'first', 'short')");
    await settle(a, b);
    await enable(store);
    await live(1, 40, a, b);
    a.at(41, `UPDATE notes SET title = 'from a', body = '${"x".repeat(3_000)}'`);
    b.at(42, "UPDATE notes SET title = 'from b'");
    await live(52, 112, a);
    const before = new Set(store.files.keys());
    b.at(115);
    await b.engine.sync();
    const unread = [...store.files].filter(([key]) => !before.has(key));
    expect(unread.length).toBeGreaterThan(0);
    for (const [key, bytes] of unread) store.files.set(key, bytes.slice(0, 10));
    a.at(175, "UPDATE notes SET body = 'short'");
    await a.engine.sync();
    for (const [key, bytes] of unread) store.files.set(key, bytes);
    b.at(176);
    await settle(a, b);
    for (const device of [a, b]) expect(device.rows("SELECT title, body FROM notes")).toEqual([["from b", "short"]]);
  });

  it("replaces a snapshot that is damaged later, and a new device waits for that", async () => {
    const store = memoryStore();
    const [a, dead] = [await open(store), await open(store)];
    dead.at(0, "INSERT INTO folders VALUES ('gone', 'back again')");
    await settle(dead, a);
    await enable(store);
    a.at(1, "DELETE FROM folders");
    await live(1, WAIT + 40, a);
    for (const now of [WAIT + 60, WAIT + 80, WAIT + 100]) { a.at(now, `INSERT INTO folders VALUES ('n${now}', 'New')`); await settle(a); }
    for (const [key, bytes] of store.files) if (key.endsWith(".snap")) store.files.set(key, bytes.slice(0, 50));
    const c = await open(store, WAIT + 101);
    await expect(c.engine.sync()).rejects.toMatchObject({ code: "DEADDROP_NOT_READY" });
    // Longer than storage takes to show a file: another device may still be about to replace it.
    c.at(WAIT + 101 + DELAY + 2);
    await expect(c.engine.sync()).rejects.toMatchObject({ code: "DEADDROP_NOT_READY" });
    await live(WAIT + 120, WAIT + 120, a);
    const written = store.files.size;
    c.at(WAIT + 120);
    await c.engine.sync();
    expect(c.rows("SELECT id FROM folders WHERE id = 'gone'")).toEqual([]);
    // Once is enough.
    await live(WAIT + 140, WAIT + 240, a);
    expect([...store.files.keys()].filter((key) => key.endsWith(".snap")).length).toBeLessThanOrEqual(3);
    expect(store.files.size).toBeLessThanOrEqual(written + 3);
  });

  it("starts from any readable snapshot with the same floor as a damaged one", async () => {
    const { store, a, b } = await pair();
    a.at(1, "INSERT INTO notes (id, title) VALUES ('gone', 'title')");
    await settle(a, b);
    a.at(2, "DELETE FROM notes");
    await live(2, WAIT + 60, a, b);
    const key = [...store.files.keys()].find((name) => name.endsWith(".snap"))!;
    const site = siteOf(a) === key.split("/")[4] ? siteOf(b) : siteOf(a);
    // As if another site had one with the same floor, a higher seq, and not yet complete.
    store.files.set(key.replace(/sites\/[0-9a-f]+/, `sites/${site}`).replace(/snap\/\d{12}/, "snap/000000000099"), new Uint8Array(20));
    const c = await open(store, WAIT + 60);
    await c.engine.sync();
    expect(c.rows("SELECT id FROM folders")).toEqual([["f"]]);
  });

  it("does not send a counter's unsent part when its table is registered again", async () => {
    const { store, a, b } = await pair();
    a.at(1, "INSERT INTO notes (id, title) VALUES ('gone', 'x'), ('kept', 'x')");
    await settle(a, b);
    b.at(2, "UPDATE notes SET opened = 5");
    await b.upgrade({ folders: SCHEMA["folders"]! });
    a.at(3, "DELETE FROM notes WHERE id = 'gone'");
    await live(3, WAIT + 60, a);
    b.at(WAIT + 61);
    expect((await b.engine.sync()).pull.restarted).toBeDefined();
    await b.upgrade(SCHEMA);
    expect((await b.engine.conflicts()).filter((conflict) => conflict.pk === "kept")).toMatchObject([{ column: "opened", value: 5n, unsent: "added" }]);
    await settle(b, a);
    for (const device of [a, b]) {
      expect(device.rows("SELECT id, opened FROM notes")).toEqual([["kept", 0]]);
      expect(cellsOf(device, "gone")).toBe(0);
    }
    expect((await (await open(store, WAIT + 62)).engine.sync()).pull.applied).toBeGreaterThan(0);
  });

  it("does not send a counter's unsent part for a row that never had a count", async () => {
    const store = memoryStore();
    const [a, b] = [await open(store), await open(store)];
    a.database.exec("UPDATE deaddrop_site SET capture = 0; INSERT INTO notes (id, title) VALUES ('old', 'x'); UPDATE deaddrop_site SET capture = 1");
    await a.upgrade(SCHEMA);
    await settle(a, b);
    await enable(store);
    b.at(2, "UPDATE notes SET opened = 5");
    await b.upgrade({ folders: SCHEMA["folders"]! });
    await live(3, WAIT + 60, a);
    b.at(WAIT + 61);
    await b.engine.sync();
    await b.upgrade(SCHEMA);
    await settle(b, a);
    for (const device of [a, b]) expect(device.rows("SELECT id, opened FROM notes")).toEqual([["old", 0]]);
  });

  it("forgets a deleted row whose custom column had concurrent values", async () => {
    const { a, b } = await pair();
    a.at(1, "INSERT INTO notes (id, pick) VALUES ('n', 'one'), ('m', 'one')");
    await settle(a, b);
    a.at(2, "UPDATE notes SET pick = 'two'");
    b.at(3, "UPDATE notes SET pick = 'three'");
    await settle(a, b);
    a.at(4, "DELETE FROM notes WHERE id = 'n'");
    // Deleted here, and written by a device that did not know.
    a.at(5, "DELETE FROM notes WHERE id = 'm'");
    b.at(6, "UPDATE notes SET pick = 'four' WHERE id = 'm'");
    await live(7, 3 * WAIT, a, b);
    for (const device of [a, b]) for (const pk of ["n", "m"]) expect(cellsOf(device, pk)).toBe(0);
    b.at(3 * WAIT + 1, "INSERT INTO notes (id, pick) VALUES ('n', 'new')");
    await settle(a, b);
    for (const device of [a, b]) expect(device.rows("SELECT id, pick FROM notes")).toEqual([["n", "new"]]);
  });

  it("agrees on a custom column when a row is inserted again while only some devices forgot it", async () => {
    // The oldest value wins, so that one kept by mistake shows.
    const oldest: Schema = { ...SCHEMA, notes: { ...SCHEMA["notes"]!, columns: { ...SCHEMA["notes"]!.columns, pick: custom((a) => a) } } };
    for (let between = WAIT - 40; between <= 2 * WAIT + 40; between += 20) {
      const store = memoryStore();
      const [a, b] = [await open(store), await open(store)];
      for (const device of [a, b]) await device.upgrade(oldest);
      a.at(1, "INSERT INTO notes (id, pick) VALUES ('n', 'one')");
      await settle(a, b);
      await enable(store);
      a.at(2, "UPDATE notes SET pick = 'two'");
      b.at(3, "UPDATE notes SET pick = 'three'");
      await settle(a, b);
      a.at(4, "DELETE FROM notes");
      await live(7, between, a, b);
      // Only a goes on, then writes the row again.
      a.at(between + 40);
      await settle(a);
      a.at(between + 41, "INSERT INTO notes (id, pick) VALUES ('n', 'new')");
      await settle(a, b, a);
      for (const device of [a, b]) expect([between, device.rows("SELECT id, pick FROM notes")]).toEqual([between, [["n", "new"]]]);
    }
  });
});
