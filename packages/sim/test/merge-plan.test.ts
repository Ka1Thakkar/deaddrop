import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { counter, custom, lww, mergeStatements, openSync, type Schema } from "@deaddrop-sync/core";
import { nodeSqliteDriver } from "@deaddrop-sync/driver-node-sqlite";
import { Prng } from "@deaddrop-sync/sim";

const noStore = { put: async () => {}, get: async () => undefined, list: async () => [], delete: async () => {} };

/** Every step of the merge's query plans that reaches deaddrop_cells without a (tbl, pk) lookup. */
async function tableWideSteps(schema: Schema, ddl: string, fill: string, analyze: boolean): Promise<string[]> {
  const database = new DatabaseSync(":memory:");
  database.exec(ddl);
  await openSync({ db: nodeSqliteDriver(database), store: noStore, schema, dataset: "plan", random: new Prng(1) });
  database.exec(fill);
  if (analyze) database.exec("ANALYZE;");
  // Creates the temporary tables; nothing is staged, so it changes nothing.
  for (const statement of mergeStatements(schema)) database.exec(statement);
  const bad: string[] = [];
  for (const statement of mergeStatements(schema)) {
    if (!statement.includes("deaddrop_cells")) continue;
    for (const row of database.prepare(`EXPLAIN QUERY PLAN ${statement}`).all()) {
      const step = String(row["detail"]);
      if (/\b(deaddrop_cells|deaddrop_own|[cekopw])\b USING/.test(step) && !/pk=\?/.test(step)) bad.push(step);
      if (/^SCAN (deaddrop_cells|deaddrop_own|[cekopw])( |$)/.test(step)) bad.push(step);
    }
  }
  return bad;
}

describe("merge query plans", () => {
  for (const analyze of [false, true]) {
    it(`reach deaddrop_cells only by (tbl, pk), so small pulls stay cheap on large tables${analyze ? " (after ANALYZE)" : ""}`, async () => {
      const fill = `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 20000) INSERT INTO items SELECT 'r' || i, i, i FROM n;`;
      const one = await tableWideSteps({ items: { pk: "id", columns: { a: lww(), b: lww() } } }, "CREATE TABLE items (id TEXT PRIMARY KEY, a, b)", fill, analyze);
      const two = await tableWideSteps(
        { items: { pk: "id", columns: { a: lww(), b: lww() } }, tags: { pk: "id", columns: { name: lww() } } },
        "CREATE TABLE items (id TEXT PRIMARY KEY, a, b); CREATE TABLE tags (id TEXT PRIMARY KEY, name)", fill, analyze);
      const policies = await tableWideSteps(
        {
          items: { pk: "id", columns: { a: lww(), b: lww({ preserve: true }), n: counter(), p: custom((x) => x) } },
          notes: { pk: "id", columns: { item: lww(), body: lww({ preserve: true }) }, parent: { table: "items", column: "item" } },
        },
        "CREATE TABLE items (id TEXT PRIMARY KEY, a, b, n INTEGER NOT NULL DEFAULT 0, p); CREATE TABLE notes (id TEXT PRIMARY KEY, item, body)",
        fill.replace("INTO items", "INTO items (id, a, b)"), analyze);
      expect([...one, ...two, ...policies]).toEqual([]);
    });
  }
});
