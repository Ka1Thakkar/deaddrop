import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import fc from "fast-check";
import { datasetRoot, encodeSegment, lww, openSync, type BlobStore, type Cell, type Schema, type SqlValue } from "@deaddrop-sync/core";
import { nodeSqliteDriver } from "@deaddrop-sync/driver-node-sqlite";
import { canonicalRow, foldCells, projectRows, Prng } from "@deaddrop-sync/sim";

const DATASET = "merge";
const SCHEMA: Schema = {
  items: { pk: "id", columns: { a: lww(), b: lww(), c: lww() } },
  tags: { pk: "id", columns: { name: lww() } },
};
const SITES = ["a".repeat(32), "b".repeat(32), "c".repeat(32)];

function memoryStore(): BlobStore & { files: Map<string, Uint8Array> } {
  const files = new Map<string, Uint8Array>();
  return {
    files,
    async put(key, bytes) { files.set(key, bytes); },
    async get(key) { return files.get(key); },
    async list(prefix) { return [...files.keys()].filter((key) => key.startsWith(prefix)); },
    async delete(key) { files.delete(key); },
  };
}

const value: fc.Arbitrary<SqlValue> = fc.oneof(
  fc.constant(null), fc.bigInt({ min: -5n, max: 5n }), fc.constantFrom(0.5, -1.25, 1.0, 0.0, -2.0), fc.constantFrom("x", "y", ""),
  fc.constantFrom(new Uint8Array([1]), new Uint8Array([])),
);
const cell: fc.Arbitrary<Cell> = fc.record({
  table: fc.constantFrom("items", "tags"),
  pk: fc.constantFrom("k0", "k1", "k2"),
  column: fc.constantFrom("-", "a", "b", "c", "name"),
  // Few distinct stamps so equal-HLC ties (broken by site) are common.
  hlc: fc.bigInt({ min: 1n, max: 4n }).map((n) => n << 16n),
  site: fc.constantFrom(...SITES),
  value,
}).filter((c) => (c.table === "items" ? c.column !== "name" : c.column === "-" || c.column === "name"))
  .map((c) => (c.column === "-" ? { ...c, value: c.hlc % 3n === 0n ? 0n : 1n } : c));

/** Write `cells` as segments, one site's cells in seq order, split at random boundaries. */
function writeSegments(store: BlobStore, cells: readonly Cell[], chunk: number): Promise<void[]> {
  const puts: Promise<void>[] = [];
  for (const site of SITES) {
    const mine = cells.filter((c) => c.site === site);
    for (let offset = 0, seq = 1; offset < mine.length; offset += chunk, seq += 1) {
      const encoded = encodeSegment({ dataset: DATASET, site, seq, cells: mine.slice(offset, offset + chunk) });
      puts.push(store.put(`${datasetRoot(DATASET)}/sites/${site}/seg/${encoded.name}`, encoded.bytes));
    }
  }
  return Promise.all(puts);
}

async function replica(store: BlobStore, seed: number) {
  const database = new DatabaseSync(":memory:");
  database.exec("CREATE TABLE items (id TEXT PRIMARY KEY, a, b, c); CREATE TABLE tags (id TEXT PRIMARY KEY, name);");
  const engine = await openSync({ db: nodeSqliteDriver(database), store, schema: SCHEMA, dataset: DATASET, random: new Prng(seed) });
  return { database, engine };
}

function dump(database: DatabaseSync): Record<string, string[]> {
  const read = (sql: string) => {
    const statement = database.prepare(sql);
    statement.setReadBigInts(true);
    return (statement.all() as Record<string, SqlValue>[]).map((row) => canonicalRow(Object.values(row))).sort();
  };
  return { items: read("SELECT id, a, b, c FROM items"), tags: read("SELECT id, name FROM tags") };
}

describe("generated merge SQL", () => {
  it("agrees with the independent oracle fold on random histories", async () => {
    await fc.assert(fc.asyncProperty(fc.array(cell, { maxLength: 40 }), fc.integer({ min: 1, max: 6 }), async (cells, chunk) => {
      const store = memoryStore();
      await writeSegments(store, cells, chunk);
      const { database, engine } = await replica(store, 1);
      await engine.pull();
      expect(dump(database)).toEqual(projectRows(SCHEMA, cells).rows);
    }), { numRuns: 300 });
  });

  it("is order-, grouping- and duplicate-insensitive", async () => {
    await fc.assert(fc.asyncProperty(fc.array(cell, { maxLength: 30 }), fc.integer({ min: 1, max: 5 }), fc.integer({ min: 1, max: 5 }), async (cells, chunkA, chunkB) => {
      // Replica A pulls everything at once; replica B pulls each segment as it
      // appears, twice, with a different grouping. They must agree.
      const storeA = memoryStore();
      await writeSegments(storeA, cells, chunkA);
      const a = await replica(storeA, 1);
      await a.engine.pull();

      const full = memoryStore();
      await writeSegments(full, cells, chunkB);
      const partial = memoryStore();
      const b = await replica(partial, 2);
      for (const [key, bytes] of [...full.files].reverse()) {
        partial.files.set(key, bytes);
        await b.engine.pull();
        await b.engine.pull();
      }
      expect(dump(b.database)).toEqual(dump(a.database));
    }), { numRuns: 200 });
  });
});

describe("equal stamps", () => {
  it("INTEGER 1 and REAL 1.0 under one stamp resolve the same in either order, and the oracle agrees", async () => {
    const results: string[] = [];
    for (const order of [[1n, 1.0], [1.0, 1n]] as const) {
      const store = memoryStore();
      const site = SITES[0]!;
      for (const [index, value] of order.entries()) {
        const cells: Cell[] = [
          { table: "tags", pk: "k", column: "-", hlc: 1n << 16n, site, value: 1n },
          { table: "tags", pk: "k", column: "name", hlc: 1n << 16n, site, value },
        ];
        const encoded = encodeSegment({ dataset: DATASET, site, seq: index + 1, cells });
        await store.put(`${datasetRoot(DATASET)}/sites/${site}/seg/${encoded.name}`, encoded.bytes);
      }
      // Files apply in seq order, so the two runs see the values in opposite orders.
      const { database, engine } = await replica(store, 1);
      await engine.pull();
      results.push(String(database.prepare("SELECT typeof(name) AS t FROM tags").get()!["t"]));
    }
    expect(results).toEqual(["real", "real"]);
    const oracle = foldCells([1n, 1.0].map((value) => ({ table: "tags", pk: "k", column: "name", hlc: 1n, site: SITES[0]!, value })));
    expect(typeof [...oracle.values()][0]!.value).toBe("number");
  });
});

describe("app writes during an apply", () => {
  it("are captured and synced, even when they land between the engine's statements", async () => {
    const store = memoryStore();
    const writer = await replica(store, 3);
    writer.database.exec("INSERT INTO items (id, a, b, c) VALUES ('w', 1, 2, 3)");
    await writer.engine.flush();

    // The reader's driver lets "another task" write on the same connection
    // right after the engine stages incoming cells, before they merge.
    const database = new DatabaseSync(":memory:");
    database.exec("CREATE TABLE items (id TEXT PRIMARY KEY, a, b, c); CREATE TABLE tags (id TEXT PRIMARY KEY, name);");
    const driver = nodeSqliteDriver(database);
    let interleaved = false;
    const interleaving = {
      ...driver,
      async run(sql: string, params?: readonly SqlValue[]) {
        const result = await driver.run(sql, params);
        if (!interleaved && sql.includes("deaddrop_incoming")) {
          interleaved = true;
          database.exec("INSERT INTO tags (id, name) VALUES ('during', 'apply')");
        }
        return result;
      },
    };
    const reader = await openSync({ db: interleaving, store, schema: SCHEMA, dataset: DATASET, random: new Prng(4) });
    await reader.pull();
    expect(interleaved).toBe(true);
    await reader.flush();

    const other = await replica(store, 5);
    await other.engine.pull();
    expect(dump(other.database).tags).toEqual([canonicalRow(["during", "apply"])]);
  });
});

describe("no echo", () => {
  it("an apply that would record local changes fails and rolls back", async () => {
    const store = memoryStore();
    const writer = await replica(store, 6);
    writer.database.exec("INSERT INTO items (id, a, b, c) VALUES ('w', 1, 2, 3)");
    await writer.engine.flush();
    const reader = await replica(store, 7);
    // Sabotage: re-enable capture whenever the engine turns it off.
    reader.database.exec(`CREATE TRIGGER sabotage AFTER UPDATE OF capture ON deaddrop_site WHEN NEW.capture = 0
      BEGIN UPDATE deaddrop_site SET capture = 1 WHERE id = 1; END;`);
    await expect(reader.engine.pull()).rejects.toMatchObject({ code: "DEADDROP_INVARIANT" });
    expect(dump(reader.database).items).toEqual([]);
  });
});

describe("capture", () => {
  async function local() {
    const store = memoryStore();
    const { database, engine } = await replica(store, 7);
    database.exec("UPDATE deaddrop_site SET clock_ms = 1000");
    const dirty = () => database.prepare("SELECT tbl, pk, col FROM deaddrop_dirty ORDER BY tbl, pk, col").all().map((r) => `${r["pk"]}.${r["col"]}`);
    return { store, database, engine, dirty };
  }

  it("records insert, update, delete and skips no-op updates", async () => {
    const { database, engine, dirty } = await local();
    database.exec("INSERT INTO items (id, a, b, c) VALUES ('k', 1, 2, 3)");
    expect(dirty()).toEqual(["k.-", "k.a", "k.b", "k.c"]);
    await engine.flush();
    expect(dirty()).toEqual([]);

    database.exec("UPDATE items SET a = 1, b = 9 WHERE id = 'k'");
    expect(dirty()).toEqual(["k.b"]);
    // Same value, different storage class, is a real change.
    database.exec("UPDATE items SET a = 1.0 WHERE id = 'k'");
    expect(dirty()).toEqual(["k.a", "k.b"]);
    await engine.flush();

    database.exec("DELETE FROM items WHERE id = 'k'");
    expect(dirty()).toEqual(["k.-"]);
  });

  it("refuses to change a synced row's primary key", async () => {
    const { database } = await local();
    database.exec("INSERT INTO items (id, a, b, c) VALUES ('k', 1, 2, 3)");
    expect(() => database.exec("UPDATE items SET id = 'other' WHERE id = 'k'")).toThrow(/primary key/);
  });

  it("stamps strictly increasing HLCs even when the clock stands still", async () => {
    const { database } = await local();
    database.exec("INSERT INTO items (id, a, b, c) VALUES ('k', 1, 2, 3)");
    for (let n = 0; n < 5; n += 1) database.exec(`UPDATE items SET a = ${n + 10} WHERE id = 'k'`);
    const statement = database.prepare("SELECT hlc FROM deaddrop_site");
    statement.setReadBigInts(true);
    const { hlc } = statement.get() as { hlc: bigint };
    expect(hlc).toBe((1000n << 16n) | 5n);
  });
});
