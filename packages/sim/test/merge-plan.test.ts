import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { lww, mergeStatements, openSync, type Schema } from "@byob-sync/core";
import { nodeSqliteDriver } from "@byob-sync/driver-node-sqlite";
import { Prng } from "@byob-sync/sim";

const noStore = { put: async () => {}, get: async () => undefined, list: async () => [], delete: async () => {} };

/** Every step of the merge's query plans that reaches byob_cells without a (tbl, pk) lookup. */
async function tableWideSteps(schema: Schema, ddl: string, fill: string, analyze: boolean): Promise<string[]> {
  const database = new DatabaseSync(":memory:");
  database.exec(ddl);
  await openSync({ db: nodeSqliteDriver(database), store: noStore, schema, dataset: "plan", random: new Prng(1) });
  database.exec(fill);
  if (analyze) database.exec("ANALYZE;");
  database.exec(`CREATE TEMP TABLE byob_incoming (tbl TEXT NOT NULL, pk NOT NULL, col TEXT NOT NULL, hlc INTEGER NOT NULL, site TEXT NOT NULL, value);
    CREATE TEMP TABLE byob_dirty_before (n INTEGER NOT NULL);
    CREATE TEMP TABLE byob_no_echo (ok INTEGER NOT NULL);`);
  const bad: string[] = [];
  for (const statement of mergeStatements(schema)) {
    if (!statement.includes("byob_cells")) continue;
    for (const row of database.prepare(`EXPLAIN QUERY PLAN ${statement}`).all()) {
      const step = String(row["detail"]);
      if (/\b(byob_cells|e|c\d+)\b USING/.test(step) && !/pk=\?/.test(step)) bad.push(step);
      if (/^SCAN (byob_cells|e|c\d+)\b/.test(step)) bad.push(step);
    }
  }
  return bad;
}

describe("merge query plans", () => {
  for (const analyze of [false, true]) {
    it(`reach byob_cells only by (tbl, pk), so small pulls stay cheap on large tables${analyze ? " (after ANALYZE)" : ""}`, async () => {
      const fill = `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 20000) INSERT INTO items SELECT 'r' || i, i, i FROM n;`;
      const one = await tableWideSteps({ items: { pk: "id", columns: { a: lww(), b: lww() } } }, "CREATE TABLE items (id TEXT PRIMARY KEY, a, b)", fill, analyze);
      const two = await tableWideSteps(
        { items: { pk: "id", columns: { a: lww(), b: lww() } }, tags: { pk: "id", columns: { name: lww() } } },
        "CREATE TABLE items (id TEXT PRIMARY KEY, a, b); CREATE TABLE tags (id TEXT PRIMARY KEY, name)", fill, analyze);
      expect([...one, ...two]).toEqual([]);
    });
  }
});
