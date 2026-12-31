/**
 * The contract every `SqlDriver` must meet, as one Vitest suite that a driver
 * runs against its own SQLite library:
 *
 *     describeSqlDriver("node:sqlite", async () => ({ driver, close }));
 */

import { afterEach, describe, expect, it } from "vitest";
import { counter, custom, lww, openSync, type BlobStore, type Schema, type SqlDriver, type SqlValue } from "@deaddrop-sync/core";
import { memoryStore } from "./index.ts";

export interface DriverTarget {
  /** A driver over a new, empty database. */
  readonly driver: SqlDriver;
  readonly close?: () => Promise<void> | void;
}

export function describeSqlDriver(name: string, target: () => Promise<DriverTarget> | DriverTarget): void {
  describe(`SqlDriver conformance: ${name}`, () => {
    const opened: DriverTarget[] = [];
    const open = async () => {
      const next = await target();
      opened.push(next);
      return next.driver;
    };
    afterEach(async () => {
      for (const { close } of opened.splice(0)) await close?.();
    });

    it("keeps every value and its storage class, both ways", async () => {
      const db = await open();
      await db.exec("CREATE TABLE t (v)");
      const values: [SqlValue, string][] = [
        [null, "null"],
        [0n, "integer"], [-1n, "integer"], [9_007_199_254_740_993n, "integer"], [2n ** 63n - 1n, "integer"], [-(2n ** 63n), "integer"],
        [1, "real"], [0, "real"], [-2.5, "real"], [1e300, "real"], [2 ** 40, "real"],
        ["", "text"], ["a\0b", "text"], ["naïve 日本 🎉", "text"], ["﻿mark", "text"],
        [new Uint8Array(), "blob"], [new Uint8Array([0, 255, 0]), "blob"],
      ];
      for (const [value, type] of values) {
        await db.run("DELETE FROM t");
        await db.run("INSERT INTO t VALUES (?)", [value]);
        const [row] = await db.all("SELECT v, typeof(v) AS type FROM t");
        expect(row!["type"], String(value)).toBe(type);
        if (value instanceof Uint8Array) expect(Array.from(row!["v"] as Uint8Array)).toEqual(Array.from(value));
        else expect(row!["v"]).toBe(value);
      }
    });

    it("returns rows by column name, whose blobs later statements do not change", async () => {
      const db = await open();
      await db.exec("CREATE TABLE t (a, b); INSERT INTO t VALUES (1, x'0102'), (2, x'0304')");
      const rows = await db.all("SELECT a AS first, b FROM t WHERE a >= ? ORDER BY a", [1n]);
      await db.all("SELECT randomblob(1000) FROM t");
      expect(rows.map((row) => [row["first"], Array.from(row["b"] as Uint8Array)])).toEqual([[1n, [1, 2]], [2n, [3, 4]]]);
      expect(await db.all("SELECT * FROM t WHERE a > 5")).toEqual([]);
    });

    it("reports how many rows a statement changed", async () => {
      const db = await open();
      await db.exec("CREATE TABLE t (v); INSERT INTO t VALUES (1), (2), (3)");
      expect((await db.run("UPDATE t SET v = 0 WHERE v > ?", [1n])).changes).toBe(2);
      expect((await db.run("DELETE FROM t WHERE v = 9")).changes).toBe(0);
    });

    it("rejects a statement that fails, and works afterwards", async () => {
      const db = await open();
      await expect(db.exec("SELECT * FROM nowhere")).rejects.toThrow(/nowhere/);
      await expect(db.all("SELEC 1")).rejects.toThrow();
      expect(await db.all("SELECT 1 AS n")).toEqual([{ n: 1n }]);
    });

    it("runs a multi-statement exec as one unit", async () => {
      const db = await open();
      await db.exec("CREATE TABLE t (v)");
      await Promise.all([
        db.exec("INSERT INTO t VALUES (1); INSERT INTO t VALUES (2); INSERT INTO t VALUES (3)"),
        db.run("INSERT INTO t VALUES (?)", ["other"]),
      ]);
      const order = (await db.all("SELECT v FROM t ORDER BY rowid")).map((row) => row["v"]);
      expect(order.filter((value) => value !== "other")).toEqual([1n, 2n, 3n]);
      expect([0, 3]).toContain(order.indexOf("other"));
    });

    it("commits a transaction, and rolls it back and rethrows when it throws", async () => {
      const db = await open();
      await db.exec("CREATE TABLE t (v)");
      const result = await db.transaction(async () => {
        await db.run("INSERT INTO t VALUES (1)");
        return "done";
      });
      expect(result).toBe("done");
      const failure = new Error("app failure");
      await expect(db.transaction(async () => {
        await db.run("INSERT INTO t VALUES (2)");
        throw failure;
      })).rejects.toBe(failure);
      await expect(db.transaction(async () => {
        await db.run("INSERT INTO t VALUES (3)");
        await db.exec("SELECT * FROM nowhere");
      })).rejects.toThrow(/nowhere/);
      expect(await db.all("SELECT v FROM t")).toEqual([{ v: 1n }]);
      await db.transaction(async () => { await db.run("INSERT INTO t VALUES (4)"); });
      expect(await db.all("SELECT v FROM t")).toEqual([{ v: 1n }, { v: 4n }]);
    });

    it("runs the engine: devices with every merge policy converge", async () => {
      const schema: Schema = {
        books: { pk: "id", columns: { title: lww(), notes: lww({ preserve: true }), opened: counter(), shelf: custom((a, b) => (a.writtenAt <= b.writtenAt ? a : b)), cover: lww() } },
        quotes: { pk: "id", columns: { book: lww(), text: lww() }, parent: { table: "books", column: "book" } },
      };
      const store: BlobStore = memoryStore();
      const devices = [];
      for (const id of [1, 2]) {
        const db = await open();
        await db.exec(`CREATE TABLE books (id TEXT PRIMARY KEY, title, notes, opened INTEGER NOT NULL DEFAULT 0, shelf, cover);
          CREATE TABLE quotes (id TEXT PRIMARY KEY, book, text)`);
        const engine = await openSync({
          db, store, schema, dataset: "drivers",
          random: { bytes: (length) => crypto.getRandomValues(new Uint8Array(length)) },
        });
        await db.run("INSERT INTO books VALUES ('b', ?, ?, ?, ?, ?)", [`title ${id}`, `notes ${id}`, BigInt(id), 1.5, new Uint8Array()]);
        await db.run("INSERT INTO quotes VALUES (?, 'b', ?)", [`q${id}`, id]);
        devices.push({ db, engine });
      }
      for (let round = 0; round < 3; round += 1) for (const { engine } of devices) await engine.sync();
      const [first, second] = await Promise.all(devices.map(async ({ db, engine }) => ({
        books: await db.all("SELECT *, typeof(shelf) AS shelf_type, typeof(cover) AS cover_type FROM books"),
        quotes: await db.all("SELECT * FROM quotes ORDER BY id"),
        conflicts: (await engine.conflicts()).map((conflict) => conflict.value),
      })));
      expect(second).toEqual(first);
      expect(first!.books).toMatchObject([{ opened: 3n, shelf_type: "real", cover_type: "blob" }]);
      expect(first!.quotes).toEqual([{ id: "q1", book: "b", text: 1 }, { id: "q2", book: "b", text: 2 }]);
      expect(first!.conflicts).toHaveLength(1);
    });
  });
}
