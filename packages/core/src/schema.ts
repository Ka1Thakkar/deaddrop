/**
 * Table registration, the deaddrop-owned tables, and the capture triggers. The
 * merge that applies incoming cells is in `merge.ts`.
 *
 * The CRDT state lives in `deaddrop_cells`, one row per (table, pk, column) holding
 * the winning value and the (hlc, site) stamp that wrote it. Column `-` is the
 * row-existence register (1 = alive, 0 = deleted). App tables are projections
 * of that state.
 *
 * Policies other than plain LWW keep extra cells beside a column `c`, under
 * names that are not identifiers, so they cannot collide with a column:
 *
 * - `c^` (preserve, custom): the *run* the value in `c` belongs to, with the
 *   same stamp. A run is a series of values one site wrote, each replacing its
 *   own previous one. Its id is the HLC of its first value.
 * - `c!<run>.<site>` (preserve, custom): the newest value of a run that lost to
 *   another run. NULL, stamped one tick after a value, means that a device
 *   which had seen that value replaced, deleted or resolved it. So a value is
 *   a live conflict exactly while its cell is not NULL.
 * - `c+<site>` (counter): what one site has added in total. The column itself
 *   has no cell. `c+000…0` is what a migration filled in, on whichever device.
 *
 * To every other device, and to the storage format, these are ordinary LWW cells.
 */

import { DeaddropError } from "./errors.ts";
import { hlcNextSql } from "./hlc.ts";
import type { SqlValue } from "./ports.ts";

export interface LwwPolicy {
  readonly kind: "lww";
  readonly preserve?: boolean;
}

/**
 * Last-writer-wins register per column, ordered by (hlc, site). With
 * `preserve`, a value that loses to a concurrent write, or whose row is deleted
 * concurrently, is kept for review: see `SyncEngine.conflicts`.
 */
export function lww(options: { readonly preserve?: boolean } = {}): LwwPolicy {
  return options.preserve ? { kind: "lww", preserve: true } : { kind: "lww" };
}

export interface CounterPolicy {
  readonly kind: "counter";
}

/**
 * An integer that concurrent changes add up in. Change it with ordinary SQL:
 * `likes = likes + 1` counts as +1, and `likes = 0` as minus whatever it was.
 * The column must be declared `NOT NULL DEFAULT 0`.
 */
export function counter(): CounterPolicy {
  return { kind: "counter" };
}

/** One of several concurrent values of a `custom` column. */
export interface Candidate {
  /** Never NULL: a NULL gives way to any other concurrent value. */
  readonly value: SqlValue;
  /** When it was written, in ms, by its writer's hybrid clock. */
  readonly writtenAt: number;
  readonly site: string;
}

/**
 * Picks the winner of two concurrent values by returning one of them. It must
 * be pure: every device runs it, on the same values in the same order, and
 * must reach the same answer. Every version of the app must ship the same one.
 * If it throws, the newest value is shown: see `PullResult.resolverErrors`.
 */
export type Resolver = (a: Candidate, b: Candidate) => Candidate;

export interface CustomPolicy {
  readonly kind: "custom";
  readonly resolve: Resolver;
}

/** Concurrent values are settled by `resolve`. A write by a device that saw the result replaces it. */
export function custom(resolve: Resolver): CustomPolicy {
  return { kind: "custom", resolve };
}

export type ColumnPolicy = LwwPolicy | CounterPolicy | CustomPolicy;

export interface TableSpec {
  /** A single TEXT or BLOB primary key column holding globally unique ids (UUIDv7 recommended). */
  readonly pk: string;
  readonly columns: Readonly<Record<string, ColumnPolicy>>;
  /**
   * The `lww` column holding the id of a row in another registered table. A row
   * that arrives before the row it points to waits until that one arrives,
   * unless this device already shows it.
   * Deleting the parent does not touch its children.
   */
  readonly parent?: { readonly table: string; readonly column: string };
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
  /** Drop every missing file from deaddrop_applied, explained or not. */
  readonly pruneUnexplained?: boolean;
  /** Drop cells of unknown tables and columns instead of parking them. */
  readonly dropParked?: boolean;
  /** Never publish a losing value this site wrote before its next value replaces it. */
  readonly skipConflictPublish?: boolean;
  /** Leave a visible row as it was while its new parent has not arrived. */
  readonly staleOrphans?: boolean;
  /** Treat a row hidden for a missing required column as one the user saw. */
  readonly settleHidden?: boolean;
  /** Merge cells from before the floor. */
  readonly refuseNothing?: boolean;
  /** Let a device that was away too long carry on. */
  readonly neverExpire?: boolean;
  /** Forget deletions without waiting. */
  readonly forgetEarly?: boolean;
  /** Start again without keeping what was not sent. */
  readonly dropUnsent?: boolean;
  /** Stop publishing forgotten deletions without a snapshot that accounts for them. */
  readonly skipFloor?: boolean;
}

const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;

export function validateSchema(schema: Schema): void {
  const tables = Object.entries(schema);
  if (tables.length === 0) throw new DeaddropError("DEADDROP_SCHEMA", "Register at least one table");
  for (const [table, spec] of tables) {
    assertIdentifier(table, "table");
    if (table.toLowerCase().startsWith("deaddrop_")) throw new DeaddropError("DEADDROP_SCHEMA", `Table name ${table} is reserved`);
    assertIdentifier(spec.pk, "primary key");
    const columns = Object.keys(spec.columns);
    if (columns.length === 0) throw new DeaddropError("DEADDROP_SCHEMA", `Table ${table} registers no columns`);
    for (const column of columns) {
      assertIdentifier(column, "column");
      if (column === spec.pk) throw new DeaddropError("DEADDROP_SCHEMA", `Primary key ${table}.${column} is not a synced column`);
      const policy = spec.columns[column];
      if (!policy || !["lww", "counter", "custom"].includes(policy.kind) || (policy.kind === "custom" && typeof policy.resolve !== "function")) {
        throw new DeaddropError("DEADDROP_SCHEMA", `Unsupported policy for ${table}.${column}`);
      }
    }
    if (spec.parent && (!Object.hasOwn(schema, spec.parent.table) || !Object.hasOwn(spec.columns, spec.parent.column) || policyName(spec.columns[spec.parent.column]!) !== "lww")) {
      throw new DeaddropError("DEADDROP_SCHEMA", `The parent of ${table} must name a registered table and a plain lww column of ${table}`);
    }
  }
}

export type PolicyName = "lww" | "preserve" | "counter" | "custom";

export function policyName(policy: ColumnPolicy): PolicyName {
  return policy.kind === "lww" && policy.preserve ? "preserve" : policy.kind;
}

/** Columns whose losing values are tracked, in `c^` and `c!…` cells. */
export function tracksVersions(policy: ColumnPolicy): boolean {
  return policyName(policy) === "preserve" || policy.kind === "custom";
}

export const runColumn = (column: string): string => `${column}^`;

/** SQL: `expr` is one of `column`'s version cells, `c!…`. A range, so that it can use an index. */
export function isVersionOf(expr: string, column: string): string {
  return `(${expr} > ${quoteText(`${column}!`)} AND ${expr} < ${quoteText(`${column}"`)})`;
}

/** SQL: `expr` is one of `column`'s contribution cells, `c+…`. */
export function isContributionTo(expr: string, column: string): string {
  return `(${expr} > ${quoteText(`${column}+`)} AND ${expr} < ${quoteText(`${column},`)})`;
}

/** SQL: the name of the version cell for a run. */
export function versionColumn(column: string, runExpr: string, siteExpr: string): string {
  return `${quoteText(`${column}!`)} || ${runExpr} || '.' || ${siteExpr}`;
}

/** SQL: the stamp just after `hlcExpr`, capped so that it stays an integer. */
export function tickAfter(hlcExpr: string): string {
  return `min(${hlcExpr}, 9223372036854775806) + 1`;
}

/** SQL condition: `run` is the run cell written together with `version`. */
export function runOf(run: string, version: string, column: string): string {
  return `${run}.tbl = ${version}.tbl AND ${run}.pk = ${version}.pk AND ${run}.col = ${quoteText(runColumn(column))} AND ${run}.hlc = ${version}.hlc AND ${run}.site = ${version}.site`;
}

/** The site part of the contribution a migration makes: every device fills in the same one. */
const MIGRATED = "0".repeat(32);

/** The largest contribution counted: far from where integer sums would overflow. */
const MAX_CONTRIBUTION = 2 ** 53;

/** SQL: a counter's value, from `deaddrop_cells`. */
export function counterSum(table: string, pkExpr: string, column: string): string {
  return `(SELECT coalesce(sum(CASE WHEN typeof(k.value) = 'integer' AND k.value BETWEEN -${MAX_CONTRIBUTION} AND ${MAX_CONTRIBUTION} THEN k.value ELSE 0 END), 0)
    FROM deaddrop_cells k WHERE k.tbl = ${quoteText(table)} AND k.pk = ${pkExpr} AND ${isContributionTo("k.col", column)})`;
}

function assertIdentifier(name: string, what: string): void {
  if (!IDENTIFIER.test(name)) throw new DeaddropError("DEADDROP_SCHEMA", `Invalid ${what} name: ${JSON.stringify(name)}`);
}

export function quoteIdentifier(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

export function quoteText(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

/**
 * Trigger time source: SQLite's own clock, unless `deaddrop_site.clock_ms` is set.
 * Only tests and the simulator set it.
 */
export const NOW_MS_SQL = "coalesce(clock_ms, CAST(unixepoch('subsec') * 1000 AS INTEGER))";

export const DEADDROP_TABLES_SQL = `
CREATE TABLE IF NOT EXISTS deaddrop_site (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  dataset TEXT NOT NULL,
  site_id TEXT NOT NULL,
  hlc INTEGER NOT NULL DEFAULT 0,
  last_seq INTEGER NOT NULL DEFAULT 0,
  capture INTEGER NOT NULL DEFAULT 1,
  clock_ms INTEGER,
  own_seq INTEGER NOT NULL DEFAULT 0,
  snap_seq INTEGER NOT NULL DEFAULT 0,
  -- Files ever recorded as applied (deaddrop_applied is pruned, this never
  -- shrinks), and its value when the last snapshot was taken.
  applied_total INTEGER NOT NULL DEFAULT 0,
  snap_applied INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS deaddrop_cells (
  tbl TEXT NOT NULL,
  pk NOT NULL,
  col TEXT NOT NULL,
  hlc INTEGER NOT NULL,
  site TEXT NOT NULL,
  value,
  PRIMARY KEY (tbl, pk, col)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS deaddrop_dirty (
  tbl TEXT NOT NULL,
  pk NOT NULL,
  col TEXT NOT NULL,
  PRIMARY KEY (tbl, pk, col)
) WITHOUT ROWID;
-- Files merged into this database. A pull drops those storage no longer has
-- once a checkpoint it applied explains their deletion: if one reappears,
-- merging it again changes nothing.
CREATE TABLE IF NOT EXISTS deaddrop_applied (
  key TEXT PRIMARY KEY
) WITHOUT ROWID;
CREATE TRIGGER IF NOT EXISTS deaddrop_applied_total AFTER INSERT ON deaddrop_applied
BEGIN
  UPDATE deaddrop_site SET applied_total = applied_total + 1 WHERE id = 1;
END;
-- The fold of every segment this site has written, up to deaddrop_site.own_seq:
-- exactly what its next checkpoint must hold.
CREATE TABLE IF NOT EXISTS deaddrop_own (
  tbl TEXT NOT NULL,
  pk NOT NULL,
  col TEXT NOT NULL,
  hlc INTEGER NOT NULL,
  site TEXT NOT NULL,
  value,
  PRIMARY KEY (tbl, pk, col)
) WITHOUT ROWID;
-- Checkpoints this site wrote, with the local clock time, for the grace period.
CREATE TABLE IF NOT EXISTS deaddrop_ckpts (
  seq INTEGER PRIMARY KEY,
  key TEXT NOT NULL,
  at INTEGER
);
-- Snapshots this site wrote, with the local clock time, for the grace period.
CREATE TABLE IF NOT EXISTS deaddrop_snaps (
  key TEXT PRIMARY KEY,
  seq INTEGER NOT NULL,
  at INTEGER
) WITHOUT ROWID;
-- Segments this database wrote, and the first checkpoint that covers each.
-- Compaction deletes only these, never another writer's files. A key is
-- recorded before its put, with landed = 0, so a put that lands but reports
-- failure leaves no file compaction does not know about.
CREATE TABLE IF NOT EXISTS deaddrop_written (
  key TEXT PRIMARY KEY,
  ckpt INTEGER,
  landed INTEGER NOT NULL
) WITHOUT ROWID;
-- Applied files storage no longer has and nothing explains: no newer
-- checkpoint of their site is known. Kept so a pull does not fetch them again.
CREATE TABLE IF NOT EXISTS deaddrop_vanished (
  key TEXT PRIMARY KEY
) WITHOUT ROWID;
-- Own files storage lost whose cells were queued to be written again,
-- because a checkpoint holding them all would be too large.
CREATE TABLE IF NOT EXISTS deaddrop_republished (
  key TEXT PRIMARY KEY
) WITHOUT ROWID;
-- Cells of tables and columns this app version does not register. How they
-- merge is unknown here, so the latest from every site is kept. Merged once an
-- upgrade registers them.
CREATE TABLE IF NOT EXISTS deaddrop_parked (
  tbl TEXT NOT NULL,
  pk NOT NULL,
  col TEXT NOT NULL,
  site TEXT NOT NULL,
  hlc INTEGER NOT NULL,
  value,
  PRIMARY KEY (tbl, pk, col, site)
) WITHOUT ROWID;
-- Live rows this device has not shown: the row they belong to has not arrived,
-- or, with an empty parent_tbl, a required column has no value. If the app
-- inserts such a row itself, or one of which only later changes had arrived, a
-- custom column still has to take in the other values: the row then names
-- itself as parent until the next pull.
CREATE TABLE IF NOT EXISTS deaddrop_waiting (
  tbl TEXT NOT NULL,
  pk NOT NULL,
  parent_tbl TEXT NOT NULL,
  parent_pk NOT NULL,
  PRIMARY KEY (tbl, pk)
) WITHOUT ROWID;
-- Every column ever registered, to notice upgrades and refuse policy changes.
CREATE TABLE IF NOT EXISTS deaddrop_columns (
  tbl TEXT NOT NULL,
  col TEXT NOT NULL,
  policy TEXT NOT NULL,
  active INTEGER NOT NULL,
  PRIMARY KEY (tbl, col)
) WITHOUT ROWID;
-- This device's place in a dataset that forgets deletions (see forget.ts). Times
-- in ms: when its last completed sync began, and its floor, null until it has
-- joined. The settings are null until it has seen them in storage.
CREATE TABLE IF NOT EXISTS deaddrop_life (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  synced_at INTEGER,
  floor INTEGER,
  expire_ms INTEGER,
  delay_ms INTEGER,
  since INTEGER,
  encrypted INTEGER,
  -- The snapshot with the highest floor seen in storage, to notice its loss.
  announced TEXT,
  -- When it was last read to see that it is intact.
  checked_at INTEGER
);
INSERT OR IGNORE INTO deaddrop_life (id) VALUES (1);
-- The floor of each snapshot this site wrote, and when.
CREATE TABLE IF NOT EXISTS deaddrop_floors (
  key TEXT PRIMARY KEY,
  floor INTEGER NOT NULL,
  at INTEGER NOT NULL
) WITHOUT ROWID;
-- Files that could not be read, and since when. After a while one counts as broken for good.
CREATE TABLE IF NOT EXISTS deaddrop_unreadable (
  key TEXT PRIMARY KEY,
  at INTEGER NOT NULL
) WITHOUT ROWID;
-- Rows of tables this app version does not register, from before this device
-- started again. Whether they still exist is known once an upgrade registers them.
CREATE TABLE IF NOT EXISTS deaddrop_stale (
  tbl TEXT NOT NULL,
  pk NOT NULL,
  PRIMARY KEY (tbl, pk)
) WITHOUT ROWID;
-- When a mark that settles a value last arrived or was made here, per row. The
-- mark itself carries the time of the value.
CREATE TABLE IF NOT EXISTS deaddrop_settled (
  tbl TEXT NOT NULL,
  pk NOT NULL,
  at INTEGER NOT NULL,
  PRIMARY KEY (tbl, pk)
) WITHOUT ROWID;
${["INSERT", "UPDATE"].map((event) => `CREATE TRIGGER IF NOT EXISTS deaddrop_settled_${event.toLowerCase()} AFTER ${event} ON deaddrop_cells
WHEN instr(NEW.col, '!') > 0 AND NEW.value IS NULL
BEGIN
  INSERT INTO deaddrop_settled (tbl, pk, at) SELECT NEW.tbl, NEW.pk, ${NOW_MS_SQL} FROM deaddrop_site WHERE id = 1
    ON CONFLICT (tbl, pk) DO UPDATE SET at = excluded.at;
END;`).join("\n")}
-- Changes this device had not sent when it started again from storage, for
-- review. kind: value, added (to a counter), inserted or deleted.
CREATE TABLE IF NOT EXISTS deaddrop_unsent (
  id INTEGER PRIMARY KEY,
  tbl TEXT NOT NULL,
  pk NOT NULL,
  col TEXT NOT NULL,
  kind TEXT NOT NULL,
  value,
  hlc INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS deaddrop_versions_idx ON deaddrop_cells (tbl, pk, col) WHERE instr(col, '!') > 0 AND value IS NOT NULL;
CREATE INDEX IF NOT EXISTS deaddrop_deleted_idx ON deaddrop_cells (tbl, pk) WHERE col = '-' AND value = 0;
`;

export const INCOMING_TABLE_SQL = `
CREATE TEMP TABLE IF NOT EXISTS deaddrop_incoming (
  tbl TEXT NOT NULL,
  pk NOT NULL,
  col TEXT NOT NULL,
  hlc INTEGER NOT NULL,
  site TEXT NOT NULL,
  value
);
CREATE INDEX IF NOT EXISTS temp.deaddrop_incoming_idx ON deaddrop_incoming (tbl, pk, col);
DELETE FROM temp.deaddrop_incoming;
`;

export const STAMP_SQL = `UPDATE deaddrop_site SET hlc = ${hlcNextSql("hlc", NOW_MS_SQL)} WHERE id = 1;`;
const CAPTURE_ON = "(SELECT capture FROM deaddrop_site WHERE id = 1) = 1";

function upsertCell(table: string, pkExpr: string, column: string, valueExpr: string, condition = ""): string {
  return `INSERT INTO deaddrop_cells (tbl, pk, col, hlc, site, value)
    SELECT ${quoteText(table)}, ${pkExpr}, ${quoteText(column)}, hlc, site_id, ${valueExpr}
    FROM deaddrop_site WHERE id = 1${condition ? ` AND ${condition}` : ""}
    ON CONFLICT (tbl, pk, col) DO UPDATE SET hlc = excluded.hlc, site = excluded.site, value = excluded.value;`;
}

/**
 * For every insert into deaddrop_dirty from a trigger. Not `INSERT OR IGNORE`: the
 * conflict clause of the app's own statement, an upsert say, overrides that.
 */
const ONCE = "ON CONFLICT (tbl, pk, col) DO NOTHING";

function markDirty(table: string, pkExpr: string, column: string, condition = ""): string {
  return `INSERT INTO deaddrop_dirty (tbl, pk, col)
    SELECT ${quoteText(table)}, ${pkExpr}, ${quoteText(column)} WHERE ${condition || "true"} ${ONCE};`;
}

const ME = "(SELECT site_id FROM deaddrop_site WHERE id = 1)";

/**
 * Mark the current value of a version-tracking column as seen and dealt with,
 * so that no device calls it a conflict. The mark is stamped one tick after
 * the value, under the value's own site: whoever writes it writes the same
 * cell, and a newer value of the same run still outranks it. A NULL value needs
 * the mark too: some device may know only an older text of its run.
 */
function supersede(table: string, pkExpr: string, column: string, condition: string): string {
  const from = `FROM deaddrop_cells w JOIN deaddrop_cells r ON ${runOf("r", "w", column)}
    WHERE w.tbl = ${quoteText(table)} AND w.pk = ${pkExpr} AND w.col = ${quoteText(column)} AND ${condition}`;
  const name = versionColumn(column, "r.value", "w.site");
  return `INSERT INTO deaddrop_cells (tbl, pk, col, hlc, site, value)
    SELECT w.tbl, w.pk, ${name}, ${tickAfter("w.hlc")}, w.site, NULL ${from}
    ON CONFLICT (tbl, pk, col) DO UPDATE SET hlc = excluded.hlc, site = excluded.site, value = NULL WHERE excluded.hlc > deaddrop_cells.hlc;
  INSERT INTO deaddrop_dirty (tbl, pk, col) SELECT w.tbl, w.pk, ${name} ${from} ${ONCE};`;
}

/** Settle the live conflicts of one column that `condition`, over `deaddrop_cells`, picks. */
export function settleVersions(table: string, pkExpr: string, column: string, condition: string): string[] {
  const where = `WHERE tbl = ${quoteText(table)} AND pk = ${pkExpr} AND ${isVersionOf("col", column)} AND value IS NOT NULL AND ${condition}`;
  return [
    `INSERT INTO deaddrop_dirty (tbl, pk, col) SELECT tbl, pk, col FROM deaddrop_cells ${where} ${ONCE};`,
    `UPDATE deaddrop_cells SET hlc = ${tickAfter("hlc")}, value = NULL ${where};`,
  ];
}

/**
 * A row inserted again may still have a value nobody here saw: it was deleted
 * while another device was writing. Keep that value as a conflict.
 */
function keepUnseen(table: string, pkExpr: string, column: string, condition: string): string[] {
  const name = versionColumn(column, "r.value", "w.site");
  const from = `FROM deaddrop_cells w JOIN deaddrop_cells r ON ${runOf("r", "w", column)}
    WHERE w.tbl = ${quoteText(table)} AND w.pk = ${pkExpr} AND w.col = ${quoteText(column)} AND ${condition}`;
  return [
    `INSERT INTO deaddrop_cells (tbl, pk, col, hlc, site, value)
      SELECT w.tbl, w.pk, ${name}, w.hlc, w.site, w.value ${from}
      ON CONFLICT (tbl, pk, col) DO UPDATE SET hlc = excluded.hlc, site = excluded.site, value = excluded.value WHERE excluded.hlc > deaddrop_cells.hlc;`,
    `INSERT INTO deaddrop_dirty (tbl, pk, col) SELECT w.tbl, w.pk, ${name} ${from}
      AND EXISTS (SELECT 1 FROM deaddrop_cells k WHERE k.tbl = w.tbl AND k.pk = w.pk AND k.col = ${name} AND k.hlc = w.hlc) ${ONCE};`,
  ];
}

/**
 * Capture one column's new value; `condition` says whether it changed.
 * `canWait`: rows of this table can be in `deaddrop_waiting`. Inserting over one is
 * a concurrent insert: the user was not shown what is there. So is inserting a
 * row without an existence cell, when files with later changes to it arrived
 * before the one that created it.
 */
function captureColumn(table: string, pkExpr: string, column: string, policy: ColumnPolicy, statement: "insert" | "update", canWait: boolean): string[] {
  const condition = statement === "update" ? changed(column) : "1";
  const name = quoteIdentifier(column);
  const waits = (which = "") => (canWait ? `EXISTS (SELECT 1 FROM deaddrop_waiting q WHERE q.tbl = ${quoteText(table)} AND q.pk = ${pkExpr}${which})` : "0");
  const insertedHere = ` AND q.parent_tbl = ${quoteText(table)} AND q.parent_pk = ${pkExpr}`;
  const hidden = `(${waits()} AND NOT ${waits(insertedHere)})`;
  const known = `EXISTS (SELECT 1 FROM deaddrop_cells e WHERE e.tbl = ${quoteText(table)} AND e.pk = ${pkExpr} AND e.col = '${EXISTS_COLUMN}')`;
  if (policy.kind === "counter") {
    const own = `${quoteText(`${column}+`)} || site_id`;
    const sum = counterSum(table, pkExpr, column);
    // A row inserted again after a deletion starts from the value inserted, not on top of the old count.
    // One the user was not shown adds to it.
    const delta = `NEW.${name} - ${statement === "update" ? `OLD.${name}` : `CASE WHEN ${hidden} OR NOT ${known} THEN 0 ELSE ${sum} END`}`;
    // Showing the recorded count (see showCounts) is no change to it.
    const counts = statement === "update" ? `${condition} AND NOT (NEW.${name} = ${sum} AND OLD.${name} <> ${sum})` : condition;
    return [
      `SELECT RAISE(ABORT, 'deaddrop: a counter column must hold an integer') WHERE typeof(NEW.${name}) <> 'integer';`,
      `INSERT INTO deaddrop_cells (tbl, pk, col, hlc, site, value)
        SELECT ${quoteText(table)}, ${pkExpr}, ${own}, hlc, site_id, ${delta} FROM deaddrop_site WHERE id = 1 AND ${counts}
        ON CONFLICT (tbl, pk, col) DO UPDATE SET hlc = excluded.hlc, site = excluded.site, value = deaddrop_cells.value + excluded.value;`,
      `SELECT RAISE(ABORT, 'deaddrop: counter out of range') FROM deaddrop_site s JOIN deaddrop_cells k ON k.tbl = ${quoteText(table)} AND k.pk = ${pkExpr} AND k.col = ${quoteText(`${column}+`)} || s.site_id
        WHERE s.id = 1 AND (typeof(k.value) <> 'integer' OR k.value NOT BETWEEN -${MAX_CONTRIBUTION} AND ${MAX_CONTRIBUTION});`,
      `INSERT INTO deaddrop_dirty (tbl, pk, col) SELECT ${quoteText(table)}, ${pkExpr}, ${own} FROM deaddrop_site s WHERE id = 1 AND ${condition}
        AND EXISTS (SELECT 1 FROM deaddrop_cells k WHERE k.tbl = ${quoteText(table)} AND k.pk = ${pkExpr} AND k.col = ${own} AND k.hlc = s.hlc) ${ONCE};`,
    ];
  }
  const write = [
    upsertCell(table, pkExpr, column, `NEW.${name}`, condition),
    markDirty(table, pkExpr, column, condition),
  ];
  if (!tracksVersions(policy)) return write;
  // The writer saw the current value: with preserve, also every conflict with
  // the same text; with custom, everything the resolver chose between.
  const current = `(SELECT w.value FROM deaddrop_cells w WHERE w.tbl = ${quoteText(table)} AND w.pk = ${pkExpr} AND w.col = ${quoteText(column)})`;
  const run = quoteText(runColumn(column));
  // An insert starts a new run. INSERT OR REPLACE fires only the insert
  // trigger, so a row that was in the app table was seen and replaced.
  const visible = `(EXISTS (SELECT 1 FROM deaddrop_cells v WHERE v.tbl = ${quoteText(table)} AND v.pk = ${pkExpr} AND v.col = '${EXISTS_COLUMN}' AND v.value = 1) AND NOT ${hidden})`;
  const continues = statement === "update" ? "deaddrop_cells.site = excluded.site" : "0";
  // Whether the user had seen the current value, and the other live ones. A
  // custom column shows the resolver's choice only once the row stops waiting.
  const custom = policy.kind === "custom";
  const shown = statement === "update" ? `NOT ${waits()}` : `(${known} AND NOT ${waits()})`;
  const seen = statement === "update" ? `w.site <> ${ME} AND ${condition}` : custom ? `(w.site = ${ME} OR ${shown})` : visible;
  const seenOthers = custom ? `${condition} AND ${shown}` : `value IS ${current} AND ${statement === "update" ? condition : visible}`;
  const unseen = `NOT ${custom ? seen : visible}`;
  return [
    ...(statement === "insert" ? keepUnseen(table, pkExpr, column, unseen) : []),
    supersede(table, pkExpr, column, seen),
    ...settleVersions(table, pkExpr, column, seenOthers),
    `INSERT INTO deaddrop_cells (tbl, pk, col, hlc, site, value)
      SELECT ${quoteText(table)}, ${pkExpr}, ${run}, hlc, site_id, hlc FROM deaddrop_site WHERE id = 1 AND ${condition}
      ON CONFLICT (tbl, pk, col) DO UPDATE SET hlc = excluded.hlc, site = excluded.site,
        value = CASE WHEN ${continues} THEN deaddrop_cells.value ELSE excluded.value END;`,
    markDirty(table, pkExpr, runColumn(column), condition),
    ...write,
  ];
}

/** Show counts that arrived before the row the app now inserted, or while it was hidden. */
function showCounts(table: string, spec: TableSpec, pkExpr: string): string[] {
  const counters = Object.entries(spec.columns).filter(([, policy]) => policy.kind === "counter").map(([column]) => [quoteIdentifier(column), counterSum(table, pkExpr, column)] as const);
  if (counters.length === 0) return [];
  return [`UPDATE ${quoteIdentifier(table)} SET ${counters.map(([name, sum]) => `${name} = ${sum}`).join(", ")}
    WHERE ${quoteIdentifier(spec.pk)} = ${pkExpr} AND (${counters.map(([name, sum]) => `${name} <> ${sum}`).join(" OR ")});`];
}

/** The app inserted a row of which it may not have been shown everything. See `deaddrop_waiting`. Before the existence cell is written. */
function nowShown(table: string, spec: TableSpec, pkExpr: string): string[] {
  const row = `tbl = ${quoteText(table)} AND pk = ${pkExpr}`;
  if (!Object.values(spec.columns).some((policy) => policy.kind === "custom")) return [`DELETE FROM deaddrop_waiting WHERE ${row};`];
  return [
    `UPDATE deaddrop_waiting SET parent_tbl = tbl, parent_pk = pk WHERE ${row};`,
    `INSERT INTO deaddrop_waiting (tbl, pk, parent_tbl, parent_pk)
      SELECT ${quoteText(table)}, ${pkExpr}, ${quoteText(table)}, ${pkExpr}
      WHERE NOT EXISTS (SELECT 1 FROM deaddrop_cells WHERE ${row} AND col = '${EXISTS_COLUMN}')
        AND EXISTS (SELECT 1 FROM deaddrop_cells WHERE ${row} AND site <> ${ME})
      ON CONFLICT (tbl, pk) DO NOTHING;`,
  ];
}

function changed(column: string): string {
  const name = quoteIdentifier(column);
  return `(OLD.${name} IS NOT NEW.${name} OR typeof(OLD.${name}) IS NOT typeof(NEW.${name}))`;
}

function triggerNames(table: string): readonly string[] {
  return ["ai", "au", "ad"].map((suffix) => quoteIdentifier(`deaddrop_${table}_${suffix}`));
}

/** Drop and recreate the capture triggers so they always match the registration. */
export function triggersSql(table: string, spec: TableSpec, shapes: Readonly<Record<string, ColumnShape>> = {}): string {
  const canWait = mayWait(spec, shapes);
  const t = quoteIdentifier(table);
  const pk = quoteIdentifier(spec.pk);
  const columns = Object.entries(spec.columns);
  const [insertName, updateName, deleteName] = triggerNames(table);
  const newPk = `NEW.${pk}`;
  const insertBody = [
    // INSERT OR IGNORE would otherwise keep the row and skip its cells.
    `SELECT RAISE(ABORT, 'deaddrop: a synced row needs a primary key') WHERE ${newPk} IS NULL;`,
    STAMP_SQL,
    ...columns.flatMap(([column, policy]) => captureColumn(table, newPk, column, policy, "insert", canWait)),
    ...showCounts(table, spec, newPk),
    ...(canWait ? nowShown(table, spec, newPk) : []),
    // Last: everything above looks at whether the row existed before.
    upsertCell(table, newPk, EXISTS_COLUMN, "1"),
    markDirty(table, newPk, EXISTS_COLUMN),
  ];
  const updateBody = [
    `SELECT RAISE(ABORT, 'deaddrop: the primary key of a synced row cannot change') WHERE OLD.${pk} IS NOT NEW.${pk};`,
    STAMP_SQL,
    ...columns.flatMap(([column, policy]) => captureColumn(table, newPk, column, policy, "update", canWait)),
  ];
  const deleteBody = [
    STAMP_SQL,
    upsertCell(table, `OLD.${pk}`, EXISTS_COLUMN, "0"),
    markDirty(table, `OLD.${pk}`, EXISTS_COLUMN),
    ...columns.filter(([, policy]) => tracksVersions(policy)).map(([column]) => supersede(table, `OLD.${pk}`, column, "1")),
  ];
  return [
    ...triggerNames(table).map((name) => `DROP TRIGGER IF EXISTS ${name};`),
    `CREATE TRIGGER ${insertName} AFTER INSERT ON ${t} WHEN ${CAPTURE_ON} BEGIN\n${insertBody.join("\n")}\nEND;`,
    `CREATE TRIGGER ${updateName} AFTER UPDATE ON ${t} WHEN ${CAPTURE_ON} BEGIN\n${updateBody.join("\n")}\nEND;`,
    `CREATE TRIGGER ${deleteName} AFTER DELETE ON ${t} WHEN ${CAPTURE_ON} BEGIN\n${deleteBody.join("\n")}\nEND;`,
  ].join("\n");
}

/** What projection and backfill need to know about a registered column of the app's table. */
export interface ColumnShape {
  /** The column's literal default as SQL text, `NULL` when it has none that is literal. */
  readonly default: string;
  /** NOT NULL without a literal default: a row without a cell for it cannot be shown. */
  readonly required: boolean;
}

export type TableShapes = Readonly<Record<string, Readonly<Record<string, ColumnShape>>>>;

/** Whether rows of a table can be in `deaddrop_waiting`. */
export function mayWait(spec: TableSpec, shapes: Readonly<Record<string, ColumnShape>>): boolean {
  return spec.parent !== undefined || Object.values(shapes).some((shape) => shape.required) || Object.values(spec.columns).some((policy) => policy.kind === "custom");
}

/** The cells that give `column` its present value in the app table, stamped with the site's clock `s`. */
function initialCells(table: string, column: string, policy: ColumnPolicy): { col: string; value: string; condition?: string }[] {
  const value = `${quoteIdentifier(table)}.${quoteIdentifier(column)}`;
  if (policy.kind === "counter") return [{ col: `${quoteText(`${column}+`)} || s.site_id`, value, condition: `typeof(${value}) = 'integer' AND ${value} <> 0` }];
  const own = { col: quoteText(column), value };
  return tracksVersions(policy) ? [{ col: quoteText(runColumn(column)), value: "s.hlc" }, own] : [own];
}

function stampInitial(table: string, spec: TableSpec, cells: readonly { col: string; value: string; condition?: string }[], missing: string): string[] {
  const t = quoteIdentifier(table);
  const pk = quoteIdentifier(spec.pk);
  return cells.flatMap(({ col, value, condition = "1" }) => [
    `INSERT OR IGNORE INTO deaddrop_dirty (tbl, pk, col)
      SELECT ${quoteText(table)}, ${t}.${pk}, ${col} FROM ${t}, deaddrop_site s WHERE s.id = 1 AND ${missing} AND ${condition};`,
    `INSERT INTO deaddrop_cells (tbl, pk, col, hlc, site, value)
      SELECT ${quoteText(table)}, ${t}.${pk}, ${col}, s.hlc, s.site_id, ${value}
      FROM ${t}, deaddrop_site s WHERE s.id = 1 AND ${missing} AND ${condition}
      ON CONFLICT (tbl, pk, col) DO NOTHING;`,
  ]);
}

// Only advance the clock when there is something to stamp, so opening an
// empty or already-synced table never reads the wall clock.
function stampIfAny(table: string, missing: string): string {
  return `UPDATE deaddrop_site SET hlc = ${hlcNextSql("hlc", NOW_MS_SQL)} WHERE id = 1 AND EXISTS (SELECT 1 FROM ${quoteIdentifier(table)} WHERE ${missing});`;
}

function noCell(table: string, spec: TableSpec, column: string): string {
  const pk = `${quoteIdentifier(table)}.${quoteIdentifier(spec.pk)}`;
  return [
    ...["deaddrop_cells", "deaddrop_parked"].map((source) => `NOT EXISTS (SELECT 1 FROM ${source} c WHERE c.tbl = ${quoteText(table)} AND c.pk = ${pk} AND c.col = ${quoteText(column)})`),
    notStale(table, spec),
  ].join(" AND ");
}

function notStale(table: string, spec: TableSpec): string {
  return `NOT EXISTS (SELECT 1 FROM deaddrop_stale c WHERE c.tbl = ${quoteText(table)} AND c.pk = ${quoteIdentifier(table)}.${quoteIdentifier(spec.pk)})`;
}

/**
 * Stamp rows that existed before the table was registered, so they sync too.
 * Rows that already have an existence cell are left alone.
 */
export function backfillSql(table: string, spec: TableSpec): string {
  const missing = noCell(table, spec, EXISTS_COLUMN);
  return [
    stampIfAny(table, missing),
    // The existence cell is written last because the others test for its absence.
    ...stampInitial(table, spec, [
      ...Object.entries(spec.columns).flatMap(([column, policy]) => initialCells(table, column, policy)),
      { col: quoteText(EXISTS_COLUMN), value: "1" },
    ], missing),
  ].join("\n");
}

/**
 * Stamp what a migration put into a column just added to a synced table.
 * Rows holding the default need no cell, and rows another device already wrote
 * the column of take that value instead.
 */
export function backfillColumnSql(table: string, spec: TableSpec, column: string, shape: ColumnShape): string {
  const policy = spec.columns[column]!;
  const value = `${quoteIdentifier(table)}.${quoteIdentifier(column)}`;
  // A counter has no cell of its own name, so look for any contribution.
  const absent = policy.kind === "counter"
    ? ["deaddrop_cells", "deaddrop_parked"].map((source) => `NOT EXISTS (SELECT 1 FROM ${source} c WHERE c.tbl = ${quoteText(table)} AND c.pk = ${quoteIdentifier(table)}.${quoteIdentifier(spec.pk)} AND ${isContributionTo("c.col", column)})`).concat(notStale(table, spec)).join(" AND ")
    : noCell(table, spec, column);
  const missing = `${absent}${shape.required ? "" : ` AND ${value} IS NOT (${shape.default})`}`;
  // Every device's migration fills in the same count, so all of them write one
  // shared contribution, and the newest wins instead of all adding up.
  const cells = initialCells(table, column, policy)
    .map((cell) => (policy.kind === "counter" ? { ...cell, col: quoteText(`${column}+${MIGRATED}`) } : cell));
  return [stampIfAny(table, missing), ...stampInitial(table, spec, cells, missing)].join("\n");
}
