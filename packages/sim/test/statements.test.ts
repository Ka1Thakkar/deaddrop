/** Every way SQL can write a row must be recorded, whether or not the row has changes that still wait to be synced. */

import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { counter, custom, lww, type Schema } from "@deaddrop-sync/core";
import { memoryStore, openDevice, settle } from "./devices.ts";

const SCHEMA: Schema = {
  notes: { pk: "id", columns: { title: lww(), body: lww({ preserve: true }), pick: custom((a, b) => (a.writtenAt <= b.writtenAt ? a : b)), opened: counter() } },
};
const DDL = "CREATE TABLE notes (id TEXT PRIMARY KEY, title, body, pick, opened INTEGER NOT NULL DEFAULT 0)";
const ROW = "VALUES ('n', 'new', 'new', 'new', 5)";
const SET = "title = 'new', body = 'new', pick = 'new', opened = 5";

const STATEMENTS = [
  `INSERT INTO notes ${ROW} ON CONFLICT (id) DO UPDATE SET title = excluded.title, body = excluded.body, pick = excluded.pick, opened = excluded.opened`,
  `INSERT OR REPLACE INTO notes ${ROW}`,
  ...["", "OR FAIL ", "OR ABORT ", "OR ROLLBACK ", "OR REPLACE ", "OR IGNORE "].map((clause) => `UPDATE ${clause}notes SET ${SET}`),
];

describe("a write to a row", () => {
  for (const statement of STATEMENTS) {
    for (const seenElsewhere of [false, true]) {
      it(`${statement.split(" VALUES")[0]!.slice(0, 40)}${statement.includes("ON CONFLICT") ? " ON CONFLICT DO UPDATE" : ""}, ${seenElsewhere ? "after another device's edit" : "never synced"}`, async () => {
        const store = memoryStore();
        const [a, b] = [await openDevice(store, SCHEMA, DDL), await openDevice(store, SCHEMA, DDL)];
        a.at(1, "INSERT INTO notes VALUES ('n', 'old', 'old', 'old', 1)");
        if (seenElsewhere) {
          await settle(a, b);
          b.at(2, "UPDATE notes SET title = 'b', body = 'b', pick = 'b', opened = opened + 1");
          await settle(a, b);
          a.at(3, "UPDATE notes SET title = 'a', body = 'a', pick = 'a', opened = opened + 1");
        }
        a.at(4, statement);
        a.at(5, statement);
        await settle(a, b);
        for (const device of [a, b]) {
          expect(device.rows("SELECT * FROM notes")).toEqual([["n", "new", "new", "new", 5]]);
          expect(await device.engine.conflicts()).toEqual([]);
        }
      });
    }
  }
});

describe("a row without a primary key", () => {
  for (const clause of ["", "OR IGNORE ", "OR REPLACE ", "OR FAIL "]) {
    it(`is refused by INSERT ${clause}`.trim(), async () => {
      const a = await openDevice(memoryStore(), SCHEMA, DDL);
      expect(() => a.at(1, `INSERT ${clause}INTO notes (title) VALUES ('lost')`)).toThrow("a synced row needs a primary key");
      expect(a.rows("SELECT * FROM notes")).toEqual([]);
    });
  }

  for (const before of ["the table was first synced", "the triggers refused it"]) {
    it(`that is there from before ${before} is reported, and syncs once repaired as the error says`, async () => {
      const store = memoryStore();
      const database = new DatabaseSync(":memory:");
      database.exec(DDL);
      const b = await openDevice(store, SCHEMA, DDL);
      if (before === "the triggers refused it") {
        const a = await openDevice(store, SCHEMA, "", {}, database);
        a.at(1, "INSERT INTO notes (id, title) VALUES ('x', 'old'), ('y', 'old')");
        await settle(a, b);
        const guard = /SELECT RAISE\(ABORT, 'deaddrop: a synced row needs a primary key'\)[^;]*;/;
        const { sql } = database.prepare("SELECT sql FROM sqlite_master WHERE name = 'deaddrop_notes_ai'").get() as { sql: string };
        expect(sql).toMatch(guard);
        database.exec(`DROP TRIGGER deaddrop_notes_ai; ${sql.replace(guard, "")}`);
      }
      database.exec("INSERT OR IGNORE INTO notes (title) VALUES ('kept'), ('dropped')");

      const error: unknown = await openDevice(store, SCHEMA, "", {}, database).catch((reason: unknown) => reason);
      expect(error).toMatchObject({ code: "DEADDROP_SCHEMA", message: expect.stringContaining("Table notes has 2 rows without a primary key (id is NULL)") as string });
      const [off = "", on = ""] = [...(error as Error).message.matchAll(/"(UPDATE [^"]*;)"/g)].map((match) => match[1]!);
      expect(off === "").toBe(before === "the table was first synced");
      database.exec(`BEGIN; ${off} UPDATE notes SET id = 'k' WHERE title = 'kept'; DELETE FROM notes WHERE id IS NULL; ${on} COMMIT`);
      // The app may go on before it opens the database again.
      if (off) database.exec("UPDATE notes SET title = 'new' WHERE id = 'x'; DELETE FROM notes WHERE id = 'y'");

      const a = await openDevice(store, SCHEMA, "", {}, database);
      a.at(2, "UPDATE notes SET body = 'edited'");
      await settle(a, b);
      const expected = [["k", "kept", "edited"], ...(off ? [["x", "new", "edited"]] : [])];
      for (const device of [a, b]) expect(device.rows("SELECT id, title, body FROM notes ORDER BY id")).toEqual(expected);
    });
  }

  /** Two synced rows, and one without a key from before the triggers refused it. */
  async function withKeyless() {
    const store = memoryStore();
    const database = new DatabaseSync(":memory:");
    const [a, b] = [await openDevice(store, SCHEMA, DDL, {}, database), await openDevice(store, SCHEMA, DDL)];
    a.at(1, "INSERT INTO notes (id, title) VALUES ('x', 'old')");
    await settle(a, b);
    database.exec("UPDATE deaddrop_site SET capture = 0; INSERT INTO notes (title) VALUES ('kept'); UPDATE deaddrop_site SET capture = 1");
    return { store, database, b };
  }
  const messageOf = (opening: Promise<unknown>) => opening.then(() => "", (error: unknown) => (error as Error).message);

  it("is reported with a warning about the whole table if a migration dropped its triggers", async () => {
    const { store, database } = await withKeyless();
    const warning = "Change nothing else in this table until openSync succeeds, as that would not sync";
    expect(await messageOf(openDevice(store, SCHEMA, "", {}, database))).not.toContain(warning);
    database.exec("DROP TRIGGER deaddrop_notes_ai; DROP TRIGGER deaddrop_notes_au; DROP TRIGGER deaddrop_notes_ad");
    const message = await messageOf(openDevice(store, SCHEMA, "", {}, database));
    expect(message).toContain(warning);
    expect(message).not.toContain("UPDATE deaddrop_site");
  });

  it("can be repaired as the error says after its table was renamed", async () => {
    const { store, database } = await withKeyless();
    database.exec("ALTER TABLE notes RENAME TO memos");
    const renamed: Schema = { memos: SCHEMA["notes"]! };
    const message = await messageOf(openDevice(store, renamed, "", {}, database));
    const [off = "", on = ""] = [...message.matchAll(/"(UPDATE [^"]*;)"/g)].map((match) => match[1]!);
    database.exec(`BEGIN; ${off} UPDATE memos SET id = 'k' WHERE id IS NULL; ${on} COMMIT`);
    const [a, c] = [await openDevice(store, renamed, "", {}, database), await openDevice(store, renamed, DDL.replaceAll("notes", "memos"))];
    await settle(a, c);
    expect(c.rows("SELECT id, title FROM memos ORDER BY id")).toEqual([["k", "kept"], ["x", "old"]]);
  });
});
