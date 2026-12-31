/**
 * The merge: SQL generated from the registration, run over the cells staged in
 * `temp.deaddrop_incoming`. It parks what this app version does not know, merges
 * the rest into `deaddrop_cells`, keeps the values that lost where the column's
 * policy asks for it, and projects the touched rows into the app tables.
 *
 * A live row is added to its app table once the row it belongs to, if any, is
 * known. A row already there always takes its new values: were it left as it
 * was, the user would edit, and so replace, text that is no longer current. A
 * registered column without a cell was unknown to the app that wrote the row,
 * and shows its default.
 */

import { DeaddropError } from "./errors.ts";
import { hlcPhysical } from "./hlc.ts";
import type { SqlDriver, SqlRow, SqlValue } from "./ports.ts";
import {
  EXISTS_COLUMN,
  INCOMING_TABLE_SQL,
  counterSum,
  isContributionTo,
  isVersionOf,
  mayWait,
  quoteIdentifier,
  quoteText,
  runColumn,
  runOf,
  tracksVersions,
  versionColumn,
  type Candidate,
  type ColumnShape,
  type Resolver,
  type Schema,
  type TableShapes,
  type TableSpec,
  type TestHooks,
} from "./schema.ts";

export interface MergePlan {
  readonly schema: Schema;
  readonly shapes: TableShapes;
  /** The merge script, leaving out tables that nothing staged can change: SQLite compiles all of it every time. */
  sqlFor(staged: ReadonlySet<string>): string;
}

export function mergePlan(schema: Schema, hooks: TestHooks = {}, shapes: TableShapes = {}): MergePlan {
  const scripts = new Map<string, string>();
  return {
    schema,
    shapes,
    sqlFor(staged) {
      const tables = Object.keys(schema).filter((table) => {
        const parent = schema[table]!.parent?.table;
        return staged.has(table) || (parent !== undefined && staged.has(parent));
      });
      const key = tables.join(",");
      let sql = scripts.get(key);
      if (sql === undefined) {
        sql = mergeStatements(schema, hooks, shapes, tables).join("\n");
        scripts.set(key, sql);
      }
      return sql;
    },
  };
}

/** Local changes, leaving out losing values: a merge may queue those (see `keepLosers`), and nothing else. */
const COUNT_DIRTY = "SELECT count(*) AS n FROM deaddrop_dirty WHERE instr(col, '!') = 0";
const CAPTURE_OFF = [
  `UPDATE deaddrop_site SET capture = 0 WHERE id = 1;`,
  `CREATE TEMP TABLE IF NOT EXISTS deaddrop_dirty_before (n INTEGER NOT NULL);`,
  `DELETE FROM temp.deaddrop_dirty_before;`,
  `INSERT INTO temp.deaddrop_dirty_before ${COUNT_DIRTY};`,
];
const CAPTURE_ON = [
  `UPDATE deaddrop_site SET capture = 1 WHERE id = 1;`,
  `CREATE TEMP TABLE IF NOT EXISTS deaddrop_no_echo (ok INTEGER NOT NULL CONSTRAINT deaddrop_no_echo CHECK (ok = 1));`,
  `INSERT INTO temp.deaddrop_no_echo SELECT (${COUNT_DIRTY}) = (SELECT n FROM temp.deaddrop_dirty_before);`,
  `DELETE FROM temp.deaddrop_no_echo;`,
];

/**
 * SQL condition: the incoming (`excluded`) cell outranks the one stored in
 * `target`. Ordered by (hlc, site, value), with values in SQLite's order and,
 * among equal numbers, REAL above INTEGER. A total order, so every replica
 * picks the same winner.
 */
export function incomingWins(target: string, hooks: TestHooks = {}): string {
  if (hooks.ignoreSiteTiebreak) return `excluded.hlc > ${target}.hlc`;
  return `(excluded.hlc > ${target}.hlc
    OR (excluded.hlc = ${target}.hlc AND excluded.site > ${target}.site)
    OR (excluded.hlc = ${target}.hlc AND excluded.site = ${target}.site
        AND ((${target}.value IS NULL AND excluded.value IS NOT NULL)
          OR excluded.value > ${target}.value
          OR (excluded.value = ${target}.value AND typeof(excluded.value) = 'real' AND typeof(${target}.value) = 'integer'))))`;
}

function upsertWinners(target: string, select: string, hooks: TestHooks = {}): string {
  return `INSERT INTO ${target} (tbl, pk, col, hlc, site, value)
    ${select}
    ON CONFLICT (tbl, pk, col) DO UPDATE SET hlc = excluded.hlc, site = excluded.site, value = excluded.value
    WHERE ${incomingWins(target, hooks)};`;
}

/** Fold `source` into `target`, two tables of cells. */
export function foldSql(target: string, source: string, hooks: TestHooks = {}): string {
  return upsertWinners(target, `SELECT tbl, pk, col, hlc, site, value FROM ${source} WHERE true`, hooks);
}

/** SQL condition: `alias` is a cell this registration knows how to merge. */
export function isRegistered(alias: string, schema: Schema): string {
  return `(${Object.entries(schema).map(([table, spec]) => {
    const names = [EXISTS_COLUMN];
    const ranges: string[] = [];
    for (const [column, policy] of Object.entries(spec.columns)) {
      if (policy.kind === "counter") {
        ranges.push(isContributionTo(`${alias}.col`, column));
        continue;
      }
      names.push(column);
      if (!tracksVersions(policy)) continue;
      names.push(runColumn(column));
      ranges.push(isVersionOf(`${alias}.col`, column));
    }
    return `(${alias}.tbl = ${quoteText(table)} AND (${[`${alias}.col IN (${names.map(quoteText).join(", ")})`, ...ranges].join(" OR ")}))`;
  }).join(" OR ")})`;
}

/**
 * The merge as one script. It turns capture off at its start and on again at
 * its end, and asserts that it recorded no local change (a CHECK constraint
 * fails otherwise). It must run as one `exec`: the app shares this connection,
 * and an app write landing while capture is off would never sync.
 */
export function mergeSql(schema: Schema, hooks: TestHooks = {}, shapes: TableShapes = {}): string {
  return mergeStatements(schema, hooks, shapes).join("\n");
}

/** The statements of `mergeSql`, one per entry, or only those that `tables` need. */
export function mergeStatements(schema: Schema, hooks: TestHooks = {}, shapes: TableShapes = {}, tables: readonly string[] = Object.keys(schema)): string[] {
  const included = Object.entries(schema).filter(([table]) => tables.includes(table));
  const statements = [...CAPTURE_OFF];
  if (!hooks.skipHlcObserve) {
    statements.push(`UPDATE deaddrop_site SET hlc = max(hlc, (SELECT coalesce(max(hlc), 0) FROM temp.deaddrop_incoming)) WHERE id = 1;`);
  }
  const unknown = `NOT ${isRegistered("i", schema)}`;
  if (!hooks.dropParked) {
    statements.push(`INSERT INTO deaddrop_parked (tbl, pk, col, site, hlc, value)
      SELECT i.tbl, i.pk, i.col, i.site, i.hlc, i.value FROM temp.deaddrop_incoming i WHERE ${unknown}
      ON CONFLICT (tbl, pk, col, site) DO UPDATE SET hlc = excluded.hlc, value = excluded.value
      WHERE ${incomingWins("deaddrop_parked", hooks)};`);
  }
  statements.push(
    `DELETE FROM temp.deaddrop_incoming AS i WHERE ${unknown};`,
    `CREATE TEMP TABLE IF NOT EXISTS deaddrop_touched (tbl TEXT NOT NULL, pk NOT NULL, PRIMARY KEY (tbl, pk)) WITHOUT ROWID;`,
    `DELETE FROM temp.deaddrop_touched;`,
    `INSERT OR IGNORE INTO temp.deaddrop_touched (tbl, pk) SELECT tbl, pk FROM temp.deaddrop_incoming;`,
  );
  const tracked = included.flatMap(([table, spec]) =>
    Object.entries(spec.columns).filter(([, policy]) => tracksVersions(policy)).map(([column]) => ({ table, column })));
  if (tracked.length > 0) {
    statements.push(
      `CREATE TEMP TABLE IF NOT EXISTS deaddrop_versions (tbl TEXT NOT NULL, pk NOT NULL, col TEXT NOT NULL, run, hlc INTEGER NOT NULL, site TEXT NOT NULL, value, stored INTEGER NOT NULL);`,
      `DELETE FROM temp.deaddrop_versions;`,
      ...tracked.flatMap(({ table, column }) => stageVersions(table, column)),
    );
  }
  statements.push(foldSql("deaddrop_cells", "temp.deaddrop_incoming", hooks));
  for (const { table, column } of tracked) statements.push(...keepLosers(table, column, hooks));

  if (included.some(([, spec]) => spec.parent)) {
    statements.push(`INSERT OR IGNORE INTO temp.deaddrop_touched (tbl, pk) ${ARRIVED_PARENTS};`);
  }
  for (const [table, spec] of included) statements.push(...projectTable(table, spec, shapes[table] ?? {}, hooks));
  return [...statements, ...CAPTURE_ON];
}

/** Waiting rows whose parent is now known, whether it arrived or the app created it here. */
const ARRIVED_PARENTS = `SELECT q.tbl, q.pk FROM deaddrop_waiting q
  CROSS JOIN deaddrop_cells e ON e.tbl = q.parent_tbl AND e.pk = q.parent_pk AND e.col = '${EXISTS_COLUMN}'`;

/** Collect every value of a column that is in play: the stored winner and what is coming in. */
function stageVersions(table: string, column: string): string[] {
  const tableText = quoteText(table);
  const columnText = quoteText(column);
  return [
    `INSERT INTO temp.deaddrop_versions
      SELECT w.tbl, w.pk, w.col, r.value, w.hlc, w.site, w.value, 1
      FROM temp.deaddrop_touched t
      CROSS JOIN deaddrop_cells w ON w.tbl = t.tbl AND w.pk = t.pk AND w.col = ${columnText}
      CROSS JOIN deaddrop_cells r ON ${runOf("r", "w", column)}
      WHERE t.tbl = ${tableText};`,
    `INSERT INTO temp.deaddrop_versions
      SELECT w.tbl, w.pk, w.col, r.value, w.hlc, w.site, w.value, 0
      FROM temp.deaddrop_incoming w
      CROSS JOIN temp.deaddrop_incoming r ON ${runOf("r", "w", column)}
      WHERE w.tbl = ${tableText} AND w.col = ${columnText};`,
  ];
}

/**
 * Keep every collected value that lost to another run. Every device derives
 * the same cell from the same two values, so it is not a local change. But if
 * this site published the losing value, its next write of the column drops it
 * from this site's files, and with it the only copy: so publish the cell too.
 */
function keepLosers(table: string, column: string, hooks: TestHooks): string[] {
  const name = versionColumn(column, "v.run", "v.site");
  const losers = `FROM temp.deaddrop_versions v
      CROSS JOIN deaddrop_cells w ON w.tbl = v.tbl AND w.pk = v.pk AND w.col = v.col
      CROSS JOIN deaddrop_cells r ON ${runOf("r", "w", column)}
      WHERE v.tbl = ${quoteText(table)} AND v.col = ${quoteText(column)} AND (v.run IS NOT r.value OR v.site <> w.site)`;
  const statements = [upsertWinners("deaddrop_cells", `SELECT v.tbl, v.pk, ${name}, v.hlc, v.site, v.value ${losers}`)];
  if (!hooks.skipConflictPublish) {
    statements.push(`INSERT OR IGNORE INTO deaddrop_dirty (tbl, pk, col)
      SELECT v.tbl, v.pk, ${name} ${losers} AND v.stored = 1
        AND EXISTS (SELECT 1 FROM deaddrop_cells k WHERE k.tbl = v.tbl AND k.pk = v.pk AND k.col = ${name} AND k.hlc = v.hlc)
        AND (EXISTS (SELECT 1 FROM deaddrop_dirty d WHERE d.tbl = v.tbl AND d.pk = v.pk AND d.col = v.col)
          OR EXISTS (SELECT 1 FROM deaddrop_own o WHERE o.tbl = v.tbl AND o.pk = v.pk AND o.col = v.col AND o.hlc = v.hlc AND o.site = v.site));`);
  }
  return statements;
}

function projectTable(table: string, spec: TableSpec, shapes: Readonly<Record<string, ColumnShape>>, hooks: TestHooks): string[] {
  const t = quoteIdentifier(table);
  const pk = quoteIdentifier(spec.pk);
  const tableText = quoteText(table);
  const touched = `SELECT pk FROM temp.deaddrop_touched WHERE tbl = ${tableText}`;
  const statements = [`DELETE FROM ${t} WHERE ${pk} IN (
      SELECT e.pk FROM deaddrop_cells e
      WHERE e.tbl = ${tableText} AND e.col = '${EXISTS_COLUMN}' AND e.value = 0 AND e.pk IN (${touched}));`];
  // CROSS JOIN fixes the join order in SQLite: touched keys first, then one
  // primary-key lookup per cell. Left to itself the planner may start from
  // every cell of the table, making a one-cell pull cost the table's size.
  const live = `FROM (${touched}) r
      CROSS JOIN deaddrop_cells e ON e.tbl = ${tableText} AND e.pk = r.pk AND e.col = '${EXISTS_COLUMN}' AND e.value = 1`;
  const required = Object.keys(spec.columns).filter((column) => shapes[column]?.required);
  const waits = mayWait(spec, shapes);
  const notShown = hooks.staleOrphans ? "1" : `NOT EXISTS (SELECT 1 FROM ${t} s WHERE s.${pk} = r.pk)`;
  if (waits) statements.push(`DELETE FROM deaddrop_waiting WHERE tbl = ${tableText} AND pk IN (${touched});`);
  if (spec.parent) {
    const parentText = quoteText(spec.parent.table);
    statements.push(
      `INSERT INTO deaddrop_waiting (tbl, pk, parent_tbl, parent_pk)
        SELECT ${tableText}, r.pk, ${parentText}, p.value ${live}
        CROSS JOIN deaddrop_cells p ON p.tbl = ${tableText} AND p.pk = r.pk AND p.col = ${quoteText(spec.parent.column)} AND p.value IS NOT NULL
        WHERE ${notShown} AND NOT EXISTS (SELECT 1 FROM deaddrop_cells x WHERE x.tbl = ${parentText} AND x.pk = p.value AND x.col = '${EXISTS_COLUMN}');`,
    );
  }
  if (required.length > 0 && !hooks.settleHidden) {
    const missing = required.map((column) => `NOT EXISTS (SELECT 1 FROM deaddrop_cells c WHERE c.tbl = ${tableText} AND c.pk = r.pk AND c.col = ${quoteText(column)})`);
    statements.push(`INSERT OR IGNORE INTO deaddrop_waiting (tbl, pk, parent_tbl, parent_pk)
      SELECT ${tableText}, r.pk, '', '' ${live} WHERE ${notShown} AND (${missing.join(" OR ")});`);
  }
  // One lookup per column rather than one join: planning a join of many
  // tables costs more than running it, and SQLite allows at most 64.
  const columns = Object.entries(spec.columns);
  const conditions = waits ? [`NOT EXISTS (SELECT 1 FROM deaddrop_waiting q WHERE q.tbl = ${tableText} AND q.pk = r.pk)`] : [];
  const values = columns.map(([column, policy]) => {
    if (policy.kind === "counter") return counterSum(table, "r.pk", column);
    const cell = `FROM deaddrop_cells c WHERE c.tbl = ${tableText} AND c.pk = r.pk AND c.col = ${quoteText(column)}`;
    const shape = shapes[column];
    if (shape?.required) conditions.push(`EXISTS (SELECT 1 ${cell})`);
    const value = `(SELECT c.value ${cell})`;
    return shape === undefined || shape.required || /^null$/i.test(shape.default) ? value : `iif(EXISTS (SELECT 1 ${cell}), ${value}, ${shape.default})`;
  });
  statements.push(`INSERT INTO ${t} (${[pk, ...columns.map(([column]) => quoteIdentifier(column))].join(", ")})
      SELECT r.pk, ${values.join(", ")}
      ${live}
      WHERE ${conditions.length > 0 ? conditions.join(" AND ") : "true"}
      ON CONFLICT (${pk}) DO UPDATE SET ${columns.map(([column]) => `${quoteIdentifier(column)} = excluded.${quoteIdentifier(column)}`).join(", ")};`);
  return statements;
}

/**
 * Merge the cells staged in `temp.deaddrop_incoming`. Call inside a transaction.
 * Returns the columns whose resolver failed, with the first error of each.
 */
export async function mergeIncoming(db: SqlDriver, plan: MergePlan): Promise<ResolverErrors> {
  const errors = new Map<string, DeaddropError>();
  const staged = new Set((await db.all("SELECT DISTINCT tbl FROM temp.deaddrop_incoming")).map((row) => String(row["tbl"])));
  await execCaptureOff(db, plan.sqlFor(staged));
  for (const [table, spec] of Object.entries(plan.schema)) {
    for (const [column, policy] of Object.entries(spec.columns)) {
      if (policy.kind !== "custom") continue;
      const error = await resolveColumn(db, table, spec, column, policy.resolve);
      if (error) errors.set(`${table}.${column}`, error);
    }
  }
  return errors;
}

export type ResolverErrors = ReadonlyMap<string, DeaddropError>;

/** Show rows waiting for a parent that is there by now: the app can create one without a merge. Call inside a transaction. */
export async function releaseWaiting(db: SqlDriver, plan: MergePlan): Promise<ResolverErrors> {
  return projectAgain(db, plan, ARRIVED_PARENTS);
}

const RECHECKED_TABLE_SQL = `CREATE TEMP TABLE IF NOT EXISTS deaddrop_rechecked (tbl TEXT NOT NULL, pk NOT NULL);
  DELETE FROM temp.deaddrop_rechecked;`;

/** After an upgrade, which may have dropped the reason: project every waiting row again. Call inside a transaction. */
export async function recheckWaiting(db: SqlDriver, plan: MergePlan): Promise<ResolverErrors> {
  if ((await db.all("SELECT 1 FROM deaddrop_waiting LIMIT 1")).length === 0) return new Map();
  // The projection clears only the entries of tables that still have a reason to wait.
  await db.exec(`${RECHECKED_TABLE_SQL}
    INSERT INTO temp.deaddrop_rechecked SELECT tbl, pk FROM deaddrop_waiting WHERE tbl IN (${Object.keys(plan.schema).map(quoteText).join(", ")});
    DELETE FROM deaddrop_waiting WHERE (tbl, pk) IN (SELECT tbl, pk FROM temp.deaddrop_rechecked);`);
  return projectAgain(db, plan, "SELECT tbl, pk FROM temp.deaddrop_rechecked");
}

export async function projectAgain(db: SqlDriver, plan: MergePlan, rows: string): Promise<ResolverErrors> {
  await db.exec(`${INCOMING_TABLE_SQL} INSERT INTO temp.deaddrop_incoming (tbl, pk, col, hlc, site, value)
    SELECT c.tbl, c.pk, c.col, c.hlc, c.site, c.value FROM (${rows}) a
    CROSS JOIN deaddrop_cells c ON c.tbl = a.tbl AND c.pk = a.pk AND c.col = '${EXISTS_COLUMN}';`);
  return mergeIncoming(db, plan);
}

export async function parentsArrived(db: SqlDriver): Promise<boolean> {
  return (await db.all(`${ARRIVED_PARENTS} LIMIT 1`)).length > 0;
}

/**
 * After `deaddrop_cells` was replaced: take rows out of the app tables that a new
 * device would not show, because they are not live, or miss a required value.
 * Call inside a transaction.
 */
export async function sweepRows(db: SqlDriver, plan: MergePlan): Promise<ResolverErrors> {
  const cell = (table: string, pk: string, column: string) => `EXISTS (SELECT 1 FROM deaddrop_cells c WHERE c.tbl = ${quoteText(table)} AND c.pk = ${pk} AND c.col = ${quoteText(column)}`;
  const tables = Object.entries(plan.schema).map(([table, spec]) => {
    const pk = `${quoteIdentifier(table)}.${quoteIdentifier(spec.pk)}`;
    const required = Object.keys(spec.columns).filter((column) => plan.shapes[table]?.[column]?.required);
    const incomplete = required.map((column) => `NOT ${cell(table, pk, column)})`).join(" OR ") || "0";
    return { table, pk, live: `${cell(table, pk, EXISTS_COLUMN)} AND c.value = 1)`, incomplete };
  });
  await execCaptureOff(db, [
    ...CAPTURE_OFF,
    RECHECKED_TABLE_SQL,
    ...tables.flatMap(({ table, pk, live, incomplete }) => [
      `INSERT INTO temp.deaddrop_rechecked SELECT ${quoteText(table)}, ${pk} FROM ${quoteIdentifier(table)} WHERE ${live} AND (${incomplete});`,
      `DELETE FROM ${quoteIdentifier(table)} WHERE NOT ${live} OR ${incomplete};`,
    ]),
    ...CAPTURE_ON,
  ].join("\n"));
  // Now that they are not shown, this makes them wait.
  return projectAgain(db, plan, "SELECT tbl, pk FROM temp.deaddrop_rechecked");
}

async function execCaptureOff(db: SqlDriver, sql: string): Promise<void> {
  try {
    await db.exec(sql);
  } catch (error) {
    if (error instanceof Error && error.message.includes("deaddrop_no_echo")) {
      throw new DeaddropError("DEADDROP_INVARIANT", "Applying incoming changes recorded new local changes");
    }
    throw error;
  }
}

/**
 * The SQL merge projects the newest value. Where a `custom` column of a touched
 * row has other live values, let the resolver choose among them all, oldest
 * first, and project its choice. The fixed order makes any pure resolver
 * converge, even one that is neither commutative nor associative. One that
 * fails must not stop the sync: the newest value then stays, and the first
 * error is returned.
 */
async function resolveColumn(db: SqlDriver, table: string, spec: TableSpec, column: string, resolve: Resolver): Promise<DeaddropError | undefined> {
  const rows = await db.all(`SELECT w.pk, w.hlc AS newest_hlc, w.site AS newest_site, w.value AS newest, x.hlc, x.site, x.value
    FROM temp.deaddrop_touched t
    CROSS JOIN deaddrop_cells w ON w.tbl = t.tbl AND w.pk = t.pk AND w.col = ${quoteText(column)}
    CROSS JOIN deaddrop_cells r ON ${runOf("r", "w", column)}
    CROSS JOIN deaddrop_cells x ON x.tbl = t.tbl AND x.pk = t.pk AND ${isVersionOf("x.col", column)}
    WHERE t.tbl = ${quoteText(table)} AND x.value IS NOT NULL AND x.col <> ${versionColumn(column, "r.value", "w.site")}
    ORDER BY t.pk, x.hlc, x.site`);
  if (rows.length === 0) return undefined;
  let failure: DeaddropError | undefined;
  const groups = new Map<string, SqlRow[]>();
  for (const row of rows) {
    const key = `${typeof row["pk"]}:${String(row["pk"])}`;
    const group = groups.get(key);
    if (group) group.push(row);
    else groups.set(key, [row]);
  }
  await db.exec(`CREATE TEMP TABLE IF NOT EXISTS deaddrop_resolved (pk NOT NULL, hlc INTEGER NOT NULL, site TEXT NOT NULL, value);
    DELETE FROM temp.deaddrop_resolved;`);
  for (const group of groups.values()) {
    const first = group[0]!;
    const candidates = group.map((row) => candidate(row["value"]!, row["hlc"], row["site"]));
    if (first["newest"] !== null) candidates.push(candidate(first["newest"]!, first["newest_hlc"], first["newest_site"]));
    const ordered = candidates.sort((a, b) => compareCandidates(a, b)).map(({ candidate }) => candidate);
    let chosen = ordered.at(-1)!;
    try {
      chosen = ordered.reduce((a, b) => {
        const winner = resolve(a, b);
        if (winner !== a && winner !== b) throw new Error("it must return one of its arguments");
        return winner;
      });
    } catch (error) {
      failure ??= new DeaddropError("DEADDROP_RESOLVER", `The resolver of ${table}.${column} failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    await db.run("INSERT INTO temp.deaddrop_resolved (pk, hlc, site, value) VALUES (?, ?, ?, ?)",
      [first["pk"]!, first["newest_hlc"]!, first["newest_site"]!, chosen.value]);
  }
  // The app may have written since the rows were read. Its write replaced the
  // newest value, and settled the others, so leave such a row alone.
  const name = quoteIdentifier(column);
  await execCaptureOff(db, [
    ...CAPTURE_OFF,
    `UPDATE ${quoteIdentifier(table)} SET ${name} = v.value
      FROM temp.deaddrop_resolved v CROSS JOIN deaddrop_cells w ON w.tbl = ${quoteText(table)} AND w.pk = v.pk AND w.col = ${quoteText(column)} AND w.hlc = v.hlc AND w.site = v.site
      WHERE ${quoteIdentifier(table)}.${quoteIdentifier(spec.pk)} = v.pk;`,
    ...CAPTURE_ON,
  ].join("\n"));
  return failure;
}

interface Stamped { readonly hlc: bigint; readonly candidate: Candidate }

function candidate(value: SqlValue, hlc: SqlValue | undefined, site: SqlValue | undefined): Stamped {
  return { hlc: hlc as bigint, candidate: { value, writtenAt: hlcPhysical(hlc as bigint), site: String(site) } };
}

function compareCandidates(a: Stamped, b: Stamped): number {
  if (a.hlc !== b.hlc) return a.hlc < b.hlc ? -1 : 1;
  return a.candidate.site < b.candidate.site ? -1 : a.candidate.site > b.candidate.site ? 1 : 0;
}
