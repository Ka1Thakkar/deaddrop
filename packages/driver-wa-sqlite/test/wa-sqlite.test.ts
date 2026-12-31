import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";
import * as SQLite from "wa-sqlite";
import SQLiteModule from "wa-sqlite/dist/wa-sqlite.mjs";
import { describeSqlDriver, memoryStore } from "@deaddrop-sync/conformance";
import { lww, openSync } from "@deaddrop-sync/core";
import { shareConnection } from "@deaddrop-sync/driver-wa-sqlite";

const wasmBinary = readFileSync(createRequire(import.meta.url).resolve("wa-sqlite/dist/wa-sqlite.wasm"));

async function database() {
  const module = await SQLiteModule({ wasmBinary });
  const sqlite3 = SQLite.Factory(module);
  const db = await sqlite3.open_v2(":memory:");
  return { connect: shareConnection(sqlite3, module, db), close: async () => { await sqlite3.close(db); } };
}

describeSqlDriver("wa-sqlite", async () => {
  const { connect, close } = await database();
  return { driver: connect(), close };
});

describe("shareConnection", () => {
  it("keeps other drivers out of a transaction, so its rollback takes only its own writes", async () => {
    const { connect } = await database();
    const [first, second] = [connect(), connect()];
    await first.exec("CREATE TABLE t (v)");
    let other: Promise<unknown> | undefined;
    const failed = first.transaction(async () => {
      await first.run("INSERT INTO t VALUES ('rolled back')");
      other = second.run("INSERT INTO t VALUES ('kept')");
      await first.run("INSERT INTO t VALUES ('rolled back too')");
      throw new Error("stop");
    });
    await expect(failed).rejects.toThrow("stop");
    await other;
    expect(await second.all("SELECT v FROM t")).toEqual([{ v: "kept" }]);
  });

  it("queues transactions of different drivers, and refuses a nested one", async () => {
    const { connect } = await database();
    const drivers = [connect(), connect(), connect()];
    await drivers[0]!.exec("CREATE TABLE t (v INTEGER); INSERT INTO t VALUES (0)");
    await Promise.all(drivers.map((driver) => driver.transaction(async () => {
      const [row] = await driver.all("SELECT v FROM t");
      await driver.run("UPDATE t SET v = ?", [(row!["v"] as bigint) + 1n]);
    })));
    expect(await drivers[0]!.all("SELECT v FROM t")).toEqual([{ v: 3n }]);
    await expect(drivers[0]!.transaction(() => drivers[0]!.transaction(async () => undefined))).rejects.toThrow(/nested/);
    expect(await drivers[0]!.all("SELECT v FROM t")).toEqual([{ v: 3n }]);
  });

  it("fails a transaction that SQLite has already rolled back", async () => {
    const { connect } = await database();
    const db = connect();
    await db.exec("CREATE TABLE t (v UNIQUE); INSERT INTO t VALUES (1)");
    await expect(db.transaction(async () => {
      await db.run("INSERT INTO t VALUES (2)");
      await db.run("INSERT OR ROLLBACK INTO t VALUES (1)").catch(() => undefined);
    })).rejects.toThrow();
    expect(await db.all("SELECT v FROM t")).toEqual([{ v: 1n }]);
  });

  it("rejects a value SQLite cannot hold, and a wrong number of parameters", async () => {
    const { connect } = await database();
    const db = connect();
    await expect(db.all("SELECT ?", [2n ** 64n])).rejects.toThrow(/parameter 1/);
    await expect(db.all("SELECT ?, ?", [1n])).rejects.toThrow(/2 parameters/);
  });

  it("syncs every app write made while the engine runs", async () => {
    const store = memoryStore();
    const devices = await Promise.all([0, 1].map(async () => {
      const { connect } = await database();
      const app = connect();
      await app.exec("CREATE TABLE t (id TEXT PRIMARY KEY, v)");
      const engine = await openSync({
        db: connect(), store, dataset: "busy", schema: { t: { pk: "id", columns: { v: lww() } } },
        random: { bytes: (length) => crypto.getRandomValues(new Uint8Array(length)) },
      });
      return { app, engine };
    }));
    const [a, b] = devices as [typeof devices[0], typeof devices[0]];
    await a.app.exec(`INSERT INTO t WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 200) SELECT 'a' || i, i FROM n`);
    await a.engine.sync();
    let done = false;
    const syncing = b.engine.sync().finally(() => { done = true; });
    let written = 0;
    // Every write takes its turn in the queue, so they land all through the sync.
    while (!done) {
      await b.app.run("INSERT INTO t VALUES (?, ?)", [`b${written}`, "typed"]);
      written += 1;
    }
    await syncing;
    expect(written).toBeGreaterThan(3);
    for (let round = 0; round < 2; round += 1) for (const { engine } of [b, a]) await engine.sync();
    const count = async ({ app }: typeof a) => (await app.all("SELECT count(*) AS n FROM t"))[0]!["n"];
    expect(await count(b)).toBe(BigInt(200 + written));
    expect(await count(a)).toBe(BigInt(200 + written));
  });
});
