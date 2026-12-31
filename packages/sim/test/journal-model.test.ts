import { describe, expect, it } from "vitest";
import { counter, custom, lww, type Schema } from "@deaddrop-sync/core";
import { memoryStore, openDevice, settle } from "./devices.ts";

/**
 * A reading journal, as a check that the policies can express a real app:
 * written text is never silently lost, metadata takes the newest value,
 * collections are sets, and each day has one pick that the first device to
 * choose decides.
 */
const JOURNAL: Schema = {
  works: { pk: "id", columns: { title: lww(), status: lww(), opened: counter() } },
  notes: { pk: "id", columns: { work: lww(), body: lww({ preserve: true }), archived: lww() }, parent: { table: "works", column: "work" } },
  passages: { pk: "id", columns: { work: lww(), text: lww({ preserve: true }), page: lww() }, parent: { table: "works", column: "work" } },
  collections: { pk: "id", columns: { name: lww() } },
  // A set: one row per member, with a key both devices derive.
  members: { pk: "id", columns: { collection: lww(), work: lww() } },
  daily: { pk: "day", columns: { passage: custom((a, b) => (a.writtenAt <= b.writtenAt ? a : b)) } },
};
const DDL = `
  CREATE TABLE works (id TEXT PRIMARY KEY, title TEXT, status TEXT, opened INTEGER NOT NULL DEFAULT 0);
  CREATE TABLE notes (id TEXT PRIMARY KEY, work TEXT, body TEXT, archived INTEGER NOT NULL DEFAULT 0);
  CREATE TABLE passages (id TEXT PRIMARY KEY, work TEXT, text TEXT, page INTEGER);
  CREATE TABLE collections (id TEXT PRIMARY KEY, name TEXT);
  CREATE TABLE members (id TEXT PRIMARY KEY, collection TEXT, work TEXT);
  CREATE TABLE daily (day TEXT PRIMARY KEY, passage TEXT);`;

async function phoneAndLaptop() {
  const store = memoryStore();
  const phone = await openDevice(store, JOURNAL, DDL);
  const laptop = await openDevice(store, JOURNAL, DDL);
  phone.at(1, `INSERT INTO works VALUES ('dune', 'Dune', 'reading', 0);
    INSERT INTO notes VALUES ('n1', 'dune', 'spice', 0);
    INSERT INTO passages VALUES ('p1', 'dune', 'Fear is the mind-killer', 8), ('p2', 'dune', 'The sleeper must awaken', 9);
    INSERT INTO collections VALUES ('sf', 'Science fiction');`);
  await settle(phone, laptop);
  return { phone, laptop, both: [phone, laptop] };
}

describe("a reading journal", () => {
  it("keeps both versions of a note edited on two devices, but takes metadata silently", async () => {
    const { phone, laptop, both } = await phoneAndLaptop();
    phone.at(10, "UPDATE notes SET body = 'spice, on the phone', archived = 1; UPDATE works SET status = 'finished'");
    laptop.at(20, "UPDATE notes SET body = 'spice, on the laptop'; UPDATE works SET status = 'abandoned'");
    await settle(...both);
    for (const device of both) {
      expect(device.rows("SELECT body, archived FROM notes")).toEqual([["spice, on the laptop", 1]]);
      expect(device.rows("SELECT status FROM works")).toEqual([["abandoned"]]);
      expect((await device.engine.conflicts()).map(({ table, column, value }) => [table, column, value])).toEqual([["notes", "body", "spice, on the phone"]]);
    }
  });

  it("lets a deletion win over an edit, and restores the text on request", async () => {
    const { phone, laptop, both } = await phoneAndLaptop();
    phone.at(10, "DELETE FROM passages WHERE id = 'p1'");
    laptop.at(5, "UPDATE passages SET text = 'Fear is the little-death' WHERE id = 'p1'");
    await settle(...both);
    const [conflict] = await laptop.engine.conflicts();
    expect(conflict).toMatchObject({ value: "Fear is the little-death", deleted: true });
    laptop.at(30, "INSERT INTO passages VALUES ('p1', 'dune', 'Fear is the little-death', 8)");
    await laptop.engine.resolveConflict(conflict!);
    await settle(...both);
    for (const device of both) {
      expect(device.rows("SELECT text FROM passages WHERE id = 'p1'")).toEqual([["Fear is the little-death"]]);
      expect(await device.engine.conflicts()).toEqual([]);
    }
  });

  it("merges collection membership as a set", async () => {
    const { phone, laptop, both } = await phoneAndLaptop();
    phone.at(10, "INSERT INTO members VALUES ('sf:dune', 'sf', 'dune')");
    laptop.at(11, "INSERT INTO members VALUES ('sf:dune', 'sf', 'dune'), ('sf:solaris', 'sf', 'solaris')");
    await settle(...both);
    for (const device of both) expect(device.rows("SELECT id FROM members ORDER BY id")).toEqual([["sf:dune"], ["sf:solaris"]]);
    phone.at(20, "DELETE FROM members WHERE id = 'sf:dune'");
    await settle(...both);
    expect(laptop.rows("SELECT id FROM members")).toEqual([["sf:solaris"]]);
  });

  it("agrees on the earliest daily pick, and counts opens from both devices", async () => {
    const { phone, laptop, both } = await phoneAndLaptop();
    phone.at(10, "INSERT INTO daily VALUES ('2027-01-01', 'p1'); UPDATE works SET opened = opened + 1");
    laptop.at(20, "INSERT INTO daily VALUES ('2027-01-01', 'p2'); UPDATE works SET opened = opened + 2");
    await settle(...both);
    for (const device of both) {
      expect(device.rows("SELECT passage FROM daily")).toEqual([["p1"]]);
      expect(device.rows("SELECT opened FROM works")).toEqual([[3]]);
    }
  });
});
