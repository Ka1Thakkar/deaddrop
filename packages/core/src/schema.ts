/**
 * Table registration and everything generated from it: byob-owned tables,
 * capture triggers, and the merge/projection SQL that applies incoming cells.
 *
 * The CRDT state lives in `byob_cells`, one row per (table, pk, column) holding
 * the winning value and the (hlc, site) stamp that wrote it. Column `-` is the
 * row-existence register (1 = alive, 0 = deleted). App tables are projections
 * of that state: a row is written to the app table only when it is alive and
 * every registered column has a value, so cells that arrive before their row
 * wait in `byob_cells` instead of being lost.
 */

import { ByobError } from "./errors.ts";
import { hlcNextSql } from "./hlc.ts";

export interface LwwPolicy {
  readonly kind: "lww";
}

/** Last-writer-wins register per column, ordered by (hlc, site). */
export function lww(): LwwPolicy {
  return { kind: "lww" };
}

export type ColumnPolicy = LwwPolicy;

export interface TableSpec {
  /** A single TEXT or BLOB primary key column holding globally unique ids (UUIDv7 recommended). */
  readonly pk: string;
  readonly columns: Readonly<Record<string, ColumnPolicy>>;
}

export type Schema = Readonly<Record<string, TableSpec>>;

/** The row-existence register's column name; never a valid SQL identifier, so it cannot collide. */
export const EXISTS_COLUMN = "-";

/** Deliberate bugs the simulator injects to prove it can catch them. Never set these in an app. */
export interface TestHooks {
  readonly ignoreSiteTiebreak?: boolean;
  readonly skipHlcObserve?: boolean;
  readonly markUnreadableApplied?: boolean;
  readonly acceptPlaintext?: boolean;
  readonly compactUncovered?: boolean;
  readonly snapshotClaimsListed?: boolean;
  /** Never republish files storage lost. */
  readonly skipRepair?: boolean;
  /** Drop every missing file from byob_applied, explained or not. */
  readonly pruneUnexplained?: boolean;
}

const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;

export function validateSchema(schema: Schema): void {
  const tables = Object.entries(schema);
  if (tables.length === 0) throw new ByobError("BYOB_SCHEMA", "Register at least one table");
  for (const [table, spec] of tables) {
    assertIdentifier(table, "table");
    if (table.toLowerCase().startsWith("byob_")) throw new ByobError("BYOB_SCHEMA", `Table name ${table} is reserved`);
    assertIdentifier(spec.pk, "primary key");
    const columns = Object.keys(spec.columns);
    if (columns.length === 0) throw new ByobError("BYOB_SCHEMA", `Table ${table} registers no columns`);
    for (const column of columns) {
      assertIdentifier(column, "column");
      if (column === spec.pk) throw new ByobError("BYOB_SCHEMA", `Primary key ${table}.${column} is not a synced column`);
      if (spec.columns[column]?.kind !== "lww") throw new ByobError("BYOB_SCHEMA", `Unsupported policy for ${table}.${column}`);
    }
  }
}

function assertIdentifier(name: string, what: string): void {
  if (!IDENTIFIER.test(name)) throw new ByobError("BYOB_SCHEMA", `Invalid ${what} name: ${JSON.stringify(name)}`);
}

export function quoteIdentifier(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

export function quoteText(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

export const BYOB_TABLES_SQL = `
CREATE TABLE IF NOT EXISTS byob_site (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  dataset TEXT NOT NULL,
  site_id TEXT NOT NULL,
  hlc INTEGER NOT NULL DEFAULT 0,
  last_seq INTEGER NOT NULL DEFAULT 0,
  capture INTEGER NOT NULL DEFAULT 1,
  clock_ms INTEGER,
  own_seq INTEGER NOT NULL DEFAULT 0,
  snap_seq INTEGER NOT NULL DEFAULT 0,
  -- Files ever recorded as applied (byob_applied is pruned, this never
  -- shrinks), and its value when the last snapshot was taken.
  applied_total INTEGER NOT NULL DEFAULT 0,
  snap_applied INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS byob_cells (
  tbl TEXT NOT NULL,
  pk NOT NULL,
  col TEXT NOT NULL,
  hlc INTEGER NOT NULL,
  site TEXT NOT NULL,
  value,
  PRIMARY KEY (tbl, pk, col)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS byob_dirty (
  tbl TEXT NOT NULL,
  pk NOT NULL,
  col TEXT NOT NULL,
  PRIMARY KEY (tbl, pk, col)
) WITHOUT ROWID;
-- Files merged into this database. A pull drops those storage no longer has
-- once a checkpoint it applied explains their deletion: if one reappears,
-- merging it again changes nothing.
CREATE TABLE IF NOT EXISTS byob_applied (
  key TEXT PRIMARY KEY
) WITHOUT ROWID;
CREATE TRIGGER IF NOT EXISTS byob_applied_total AFTER INSERT ON byob_applied
BEGIN
  UPDATE byob_site SET applied_total = applied_total + 1 WHERE id = 1;
END;
-- The fold of every segment this site has written, up to byob_site.own_seq:
-- exactly what its next checkpoint must hold.
CREATE TABLE IF NOT EXISTS byob_own (
  tbl TEXT NOT NULL,
  pk NOT NULL,
  col TEXT NOT NULL,
  hlc INTEGER NOT NULL,
  site TEXT NOT NULL,
  value,
  PRIMARY KEY (tbl, pk, col)
) WITHOUT ROWID;
-- Checkpoints this site wrote, with the local clock time, for the grace period.
CREATE TABLE IF NOT EXISTS byob_ckpts (
  seq INTEGER PRIMARY KEY,
  key TEXT NOT NULL,
  at INTEGER
);
-- Snapshots this site wrote, with the local clock time, for the grace period.
CREATE TABLE IF NOT EXISTS byob_snaps (
  key TEXT PRIMARY KEY,
  seq INTEGER NOT NULL,
  at INTEGER
) WITHOUT ROWID;
-- Segments this database wrote, and the first checkpoint that covers each.
-- Compaction deletes only these, never another writer's files. A key is
-- recorded before its put, with landed = 0, so a put that lands but reports
-- failure leaves no file compaction does not know about.
CREATE TABLE IF NOT EXISTS byob_written (
  key TEXT PRIMARY KEY,
  ckpt INTEGER,
  landed INTEGER NOT NULL
) WITHOUT ROWID;
-- Applied files storage no longer has and nothing explains: no newer
-- checkpoint of their site is known. Kept so a pull does not fetch them again.
CREATE TABLE IF NOT EXISTS byob_vanished (
  key TEXT PRIMARY KEY
) WITHOUT ROWID;
-- Own files storage lost whose cells were queued to be written again,
-- because a checkpoint holding them all would be too large.
CREATE TABLE IF NOT EXISTS byob_republished (
  key TEXT PRIMARY KEY
) WITHOUT ROWID;
`;

export const INCOMING_TABLE_SQL = `
CREATE TEMP TABLE IF NOT EXISTS byob_incoming (
  tbl TEXT NOT NULL,
  pk NOT NULL,
  col TEXT NOT NULL,
  hlc INTEGER NOT NULL,
  site TEXT NOT NULL,
  value
);
DELETE FROM temp.byob_incoming;
`;

/**
 * Trigger time source: SQLite's own clock, unless `byob_site.clock_ms` is set.
 * Only tests and the simulator set it.
 */
const NOW_MS_SQL = "coalesce(clock_ms, CAST(unixepoch('subsec') * 1000 AS INTEGER))";
const STAMP_SQL = `UPDATE byob_site SET hlc = ${hlcNextSql("hlc", NOW_MS_SQL)} WHERE id = 1;`;
const CAPTURE_ON = "(SELECT capture FROM byob_site WHERE id = 1) = 1";

function upsertCell(table: string, pkExpr: string, column: string, valueExpr: string, condition = ""): string {
  return `INSERT INTO byob_cells (tbl, pk, col, hlc, site, value)
    SELECT ${quoteText(table)}, ${pkExpr}, ${quoteText(column)}, hlc, site_id, ${valueExpr}
    FROM byob_site WHERE id = 1${condition ? ` AND ${condition}` : ""}
    ON CONFLICT (tbl, pk, col) DO UPDATE SET hlc = excluded.hlc, site = excluded.site, value = excluded.value;`;
}

function markDirty(table: string, pkExpr: string, column: string, condition = ""): string {
  return `INSERT OR IGNORE INTO byob_dirty (tbl, pk, col)
    SELECT ${quoteText(table)}, ${pkExpr}, ${quoteText(column)}${condition ? ` WHERE ${condition}` : ""};`;
}

function changed(column: string): string {
  const name = quoteIdentifier(column);
  return `(OLD.${name} IS NOT NEW.${name} OR typeof(OLD.${name}) IS NOT typeof(NEW.${name}))`;
}

function triggerNames(table: string): readonly string[] {
  return ["ai", "au", "ad"].map((suffix) => quoteIdentifier(`byob_${table}_${suffix}`));
}

/** Drop and recreate the capture triggers so they always match the registration. */
export function triggersSql(table: string, spec: TableSpec): string {
  const t = quoteIdentifier(table);
  const pk = quoteIdentifier(spec.pk);
  const columns = Object.keys(spec.columns);
  const [insertName, updateName, deleteName] = triggerNames(table);
  const newPk = `NEW.${pk}`;
  const insertBody = [
    STAMP_SQL,
    upsertCell(table, newPk, EXISTS_COLUMN, "1"),
    markDirty(table, newPk, EXISTS_COLUMN),
    ...columns.flatMap((column) => [
      upsertCell(table, newPk, column, `NEW.${quoteIdentifier(column)}`),
      markDirty(table, newPk, column),
    ]),
  ];
  const updateBody = [
    `SELECT RAISE(ABORT, 'byob-sync: the primary key of a synced row cannot change') WHERE OLD.${pk} IS NOT NEW.${pk};`,
    STAMP_SQL,
    ...columns.flatMap((column) => [
      upsertCell(table, newPk, column, `NEW.${quoteIdentifier(column)}`, changed(column)),
      markDirty(table, newPk, column, changed(column)),
    ]),
  ];
  const deleteBody = [
    STAMP_SQL,
    upsertCell(table, `OLD.${pk}`, EXISTS_COLUMN, "0"),
    markDirty(table, `OLD.${pk}`, EXISTS_COLUMN),
  ];
  return [
    ...triggerNames(table).map((name) => `DROP TRIGGER IF EXISTS ${name};`),
    `CREATE TRIGGER ${insertName} AFTER INSERT ON ${t} WHEN ${CAPTURE_ON} BEGIN\n${insertBody.join("\n")}\nEND;`,
    `CREATE TRIGGER ${updateName} AFTER UPDATE ON ${t} WHEN ${CAPTURE_ON} BEGIN\n${updateBody.join("\n")}\nEND;`,
    `CREATE TRIGGER ${deleteName} AFTER DELETE ON ${t} WHEN ${CAPTURE_ON} BEGIN\n${deleteBody.join("\n")}\nEND;`,
  ].join("\n");
}

/**
 * Stamp rows that existed before the table was registered, so they sync too.
 * Rows that already have an existence cell are left alone.
 */
export function backfillSql(table: string, spec: TableSpec): string {
  const t = quoteIdentifier(table);
  const pk = quoteIdentifier(spec.pk);
  const missing = `NOT EXISTS (SELECT 1 FROM byob_cells c WHERE c.tbl = ${quoteText(table)} AND c.pk = ${t}.${pk} AND c.col = '${EXISTS_COLUMN}')`;
  const columns: [string, string][] = [
    [EXISTS_COLUMN, "1"],
    ...Object.keys(spec.columns).map((column): [string, string] => [column, `${t}.${quoteIdentifier(column)}`]),
  ];
  // The existence cell is written last because the others test for its absence.
  const ordered = [...columns.slice(1), columns[0]!];
  return [
    // Only advance the clock when there is something to stamp, so opening an
    // empty or already-synced table never reads the wall clock.
    `UPDATE byob_site SET hlc = ${hlcNextSql("hlc", NOW_MS_SQL)} WHERE id = 1 AND EXISTS (SELECT 1 FROM ${t} WHERE ${missing});`,
    ...ordered.flatMap(([column, valueExpr]) => [
      `INSERT OR IGNORE INTO byob_dirty (tbl, pk, col)
        SELECT ${quoteText(table)}, ${t}.${pk}, ${quoteText(column)} FROM ${t} WHERE ${missing};`,
      `INSERT INTO byob_cells (tbl, pk, col, hlc, site, value)
        SELECT ${quoteText(table)}, ${t}.${pk}, ${quoteText(column)}, s.hlc, s.site_id, ${valueExpr}
        FROM ${t}, byob_site s WHERE s.id = 1 AND ${missing}
        ON CONFLICT (tbl, pk, col) DO NOTHING;`,
    ]),
  ].join("\n");
}

/**
 * Is the incoming stamp strictly greater than the stored one? Ordered by
 * (hlc, site, value), with values in SQLite's order and, among equal numbers,
 * REAL above INTEGER. A total order, so every replica picks the same winner.
 */
function incomingWins(hooks: TestHooks): string {
  if (hooks.ignoreSiteTiebreak) return "excluded.hlc > byob_cells.hlc";
  return `(excluded.hlc > byob_cells.hlc
    OR (excluded.hlc = byob_cells.hlc AND excluded.site > byob_cells.site)
    OR (excluded.hlc = byob_cells.hlc AND excluded.site = byob_cells.site
        AND ((byob_cells.value IS NULL AND excluded.value IS NOT NULL)
          OR excluded.value > byob_cells.value
          OR (excluded.value = byob_cells.value AND typeof(excluded.value) = 'real' AND typeof(byob_cells.value) = 'integer'))))`;
}

/**
 * Merge everything in `temp.byob_incoming` into `byob_cells`, then project the
 * touched rows into the app tables.
 *
 * The script turns capture off at its start and on again at its end, and
 * asserts that it recorded no local change (a CHECK constraint fails
 * otherwise). It must run as one `exec`: the app shares this connection, and
 * an app write landing while capture is off would never sync.
 */
export function mergeSql(schema: Schema, hooks: TestHooks = {}): string {
  return mergeStatements(schema, hooks).join("\n");
}

/** The statements of `mergeSql`, one per entry, for inspection (query plans) in tests. */
export function mergeStatements(schema: Schema, hooks: TestHooks = {}): string[] {
  const statements: string[] = [
    `UPDATE byob_site SET capture = 0 WHERE id = 1;`,
    `CREATE TEMP TABLE IF NOT EXISTS byob_dirty_before (n INTEGER NOT NULL);`,
    `DELETE FROM temp.byob_dirty_before;`,
    `INSERT INTO temp.byob_dirty_before SELECT count(*) FROM byob_dirty;`,
  ];
  if (!hooks.skipHlcObserve) {
    statements.push(`UPDATE byob_site SET hlc = max(hlc, (SELECT coalesce(max(hlc), 0) FROM temp.byob_incoming)) WHERE id = 1;`);
  }
  statements.push(`INSERT INTO byob_cells (tbl, pk, col, hlc, site, value)
    SELECT tbl, pk, col, hlc, site, value FROM temp.byob_incoming WHERE true
    ON CONFLICT (tbl, pk, col) DO UPDATE SET hlc = excluded.hlc, site = excluded.site, value = excluded.value
    WHERE ${incomingWins(hooks)};`);
  for (const [table, spec] of Object.entries(schema)) {
    const t = quoteIdentifier(table);
    const pk = quoteIdentifier(spec.pk);
    const tableText = quoteText(table);
    const touched = `SELECT DISTINCT pk FROM temp.byob_incoming WHERE tbl = ${tableText}`;
    statements.push(`DELETE FROM ${t} WHERE ${pk} IN (
      SELECT e.pk FROM byob_cells e
      WHERE e.tbl = ${tableText} AND e.col = '${EXISTS_COLUMN}' AND e.value = 0 AND e.pk IN (${touched}));`);
    const columns = Object.keys(spec.columns);
    // CROSS JOIN fixes the join order in SQLite: touched keys first, then one
    // primary-key lookup per cell. Left to itself the planner may start from
    // every cell of the table, making a one-cell pull cost the table's size.
    const joins = columns.map((column, index) =>
      `CROSS JOIN byob_cells c${index} ON c${index}.tbl = ${tableText} AND c${index}.pk = r.pk AND c${index}.col = ${quoteText(column)}`);
    statements.push(`INSERT INTO ${t} (${[pk, ...columns.map(quoteIdentifier)].join(", ")})
      SELECT r.pk, ${columns.map((_, index) => `c${index}.value`).join(", ")}
      FROM (${touched}) r
      CROSS JOIN byob_cells e ON e.tbl = ${tableText} AND e.pk = r.pk AND e.col = '${EXISTS_COLUMN}' AND e.value = 1
      ${joins.join("\n      ")}
      WHERE true
      ON CONFLICT (${pk}) DO UPDATE SET ${columns.map((column) => `${quoteIdentifier(column)} = excluded.${quoteIdentifier(column)}`).join(", ")};`);
  }
  statements.push(
    `UPDATE byob_site SET capture = 1 WHERE id = 1;`,
    `CREATE TEMP TABLE IF NOT EXISTS byob_no_echo (ok INTEGER NOT NULL CONSTRAINT byob_no_echo CHECK (ok = 1));`,
    `INSERT INTO temp.byob_no_echo SELECT (SELECT count(*) FROM byob_dirty) = (SELECT n FROM temp.byob_dirty_before);`,
    `DELETE FROM temp.byob_no_echo;`,
  );
  return statements;
}
