/**
 * Review of the values that `lww({ preserve: true })` columns kept, and of
 * changes this device could not send because it was away too long.
 */

import { hlcPhysical } from "./hlc.ts";
import type { SqlDriver, SqlValue } from "./ports.ts";
import { EXISTS_COLUMN, isVersionOf, policyName, quoteIdentifier, quoteText, runOf, settleVersions, tickAfter, versionColumn, type Schema } from "./schema.ts";

/** A value that lost to a concurrent edit, or whose row was deleted concurrently; or an unsent change. */
export interface Conflict {
  readonly table: string;
  readonly pk: SqlValue;
  readonly column: string;
  /** The value that lost. */
  readonly value: SqlValue;
  /** The value that won, or null when the row is deleted. */
  readonly current: SqlValue;
  /** Whether the row is deleted. To bring it back, insert it again. */
  readonly deleted: boolean;
  /** When the losing value was written, in ms, by its writer's hybrid clock. */
  readonly writtenAt: number;
  /**
   * Set for a change, of any column, that this device had not sent when it
   * started again from storage (see `enableForgetting`). Only this device
   * lists it, and it is not applied. To apply it, make the change again.
   *
   * - `value`: `value` was written to the column.
   * - `added`: `value` was added to the counter.
   * - `inserted`: the row was added, and no column of it is listed. `column` is `-`.
   * - `deleted`: the row was deleted. `column` is `-`.
   */
  readonly unsent?: "value" | "added" | "inserted" | "deleted";
}

/** The current value of a deleted row, if whoever deleted it had not seen it. */
function unseenByDeleter(table: string, column: string): string {
  return `deaddrop_cells d
    CROSS JOIN deaddrop_cells w ON w.tbl = d.tbl AND w.pk = d.pk AND w.col = ${quoteText(column)} AND w.value IS NOT NULL
    CROSS JOIN deaddrop_cells r ON ${runOf("r", "w", column)}
    WHERE d.col = '${EXISTS_COLUMN}' AND d.value = 0 AND d.tbl = ${quoteText(table)}
      AND NOT EXISTS (SELECT 1 FROM deaddrop_cells m WHERE m.tbl = w.tbl AND m.pk = w.pk AND m.col = ${versionColumn(column, "r.value", "w.site")} AND m.hlc > w.hlc)`;
}

export async function listConflicts(db: SqlDriver, schema: Schema): Promise<Conflict[]> {
  const conflicts: Conflict[] = [];
  for (const [table, spec] of Object.entries(schema)) {
    for (const [column, policy] of Object.entries(spec.columns)) {
      if (policyName(policy) !== "preserve") continue;
      // Equal values, from devices that wrote the same text, are one conflict, or none if they equal the winner.
      const rows = await db.all(`
        SELECT x.pk AS pk, x.hlc AS hlc, x.value AS value, w.value AS current, e.value AS alive
        FROM deaddrop_cells x
        CROSS JOIN deaddrop_cells w ON w.tbl = x.tbl AND w.pk = x.pk AND w.col = ${quoteText(column)}
        CROSS JOIN deaddrop_cells r ON ${runOf("r", "w", column)}
        CROSS JOIN deaddrop_cells e ON e.tbl = x.tbl AND e.pk = x.pk AND e.col = '${EXISTS_COLUMN}'
        WHERE x.tbl = ${quoteText(table)} AND ${isVersionOf("x.col", column)} AND instr(x.col, '!') > 0 AND x.value IS NOT NULL
          AND x.col <> ${versionColumn(column, "r.value", "w.site")}
          AND (e.value = 0 OR x.value IS NOT w.value)
        UNION ALL
        SELECT w.pk, w.hlc, w.value, NULL, 0 FROM ${unseenByDeleter(table, column)}
        ORDER BY 1, 2`);
      const seen = new Set<string>();
      for (const row of rows) {
        const identity = JSON.stringify([row["pk"], row["value"]].map((part) => [typeof part, part instanceof Uint8Array ? [...part] : String(part)]));
        if (seen.has(identity)) continue;
        seen.add(identity);
        const deleted = row["alive"] === 0n;
        conflicts.push({
          table, pk: row["pk"]!, column, value: row["value"]!, current: deleted ? null : row["current"] ?? null, deleted,
          writtenAt: hlcPhysical(row["hlc"] as bigint),
        });
      }
    }
  }
  return [...conflicts, ...(await listUnsent(db, schema))];
}

async function listUnsent(db: SqlDriver, schema: Schema): Promise<Conflict[]> {
  const listed: Conflict[] = [];
  for (const row of await db.all("SELECT tbl, pk, col, kind, value, hlc FROM deaddrop_unsent ORDER BY id")) {
    const table = String(row["tbl"]);
    const column = String(row["col"]);
    const pk = row["pk"]!;
    const spec = Object.hasOwn(schema, table) ? schema[table] : undefined;
    const shown = spec && Object.hasOwn(spec.columns, column) ? quoteIdentifier(column) : "NULL";
    const [held] = spec ? await db.all(`SELECT ${shown} AS current FROM ${quoteIdentifier(table)} WHERE ${quoteIdentifier(spec.pk)} = ?`, [pk]) : [];
    listed.push({
      table, pk, column, value: row["value"] ?? null, current: held?.["current"] ?? null, deleted: !held,
      writtenAt: hlcPhysical(row["hlc"] as bigint), unsent: String(row["kind"]) as NonNullable<Conflict["unsent"]>,
    });
  }
  return listed;
}

/** Returns whether it was still listed. */
export async function settleUnsent(db: SqlDriver, { table, pk, column, value }: Pick<Conflict, "table" | "pk" | "column" | "value">): Promise<boolean> {
  return (await db.run("DELETE FROM deaddrop_unsent WHERE tbl = ? AND pk = ? AND col = ? AND value IS ?", [table, pk, column, value])).changes > 0;
}

// Staged, because statements name the same value in several places and not
// every driver binds numbered parameters.
const SETTLING_TABLE_SQL = `CREATE TEMP TABLE IF NOT EXISTS deaddrop_settling (pk NOT NULL, value);
  DELETE FROM temp.deaddrop_settling;`;
const PK = "(SELECT pk FROM temp.deaddrop_settling)";
const VALUE = "(SELECT value FROM temp.deaddrop_settling)";

/** Mark a conflict as dealt with. Call inside a transaction. Returns whether it was still open. */
export async function settleConflict(db: SqlDriver, conflict: Pick<Conflict, "table" | "pk" | "column" | "value">): Promise<boolean> {
  const { table, pk, column, value } = conflict;
  const open = `EXISTS (SELECT 1 FROM deaddrop_cells WHERE tbl = ${quoteText(table)} AND pk = ${PK} AND ${isVersionOf("col", column)} AND value IS ${VALUE})`;
  const unseen = `${unseenByDeleter(table, column)} AND w.pk = ${PK} AND w.value IS ${VALUE}`;
  if (value === null) return false;
  await db.exec(SETTLING_TABLE_SQL);
  await db.run("INSERT INTO temp.deaddrop_settling (pk, value) VALUES (?, ?)", [pk, value]);
  const [found] = await db.all(`SELECT ${open} OR EXISTS (SELECT 1 FROM ${unseen}) AS open`);
  if (found!["open"] !== 1n) return false;
  const name = versionColumn(column, "r.value", "w.site");
  await db.run(`INSERT OR IGNORE INTO deaddrop_dirty (tbl, pk, col) SELECT w.tbl, w.pk, ${name} FROM ${unseen}`);
  await db.run(`INSERT INTO deaddrop_cells (tbl, pk, col, hlc, site, value)
    SELECT w.tbl, w.pk, ${name}, ${tickAfter("w.hlc")}, w.site, NULL FROM ${unseen}
    ON CONFLICT (tbl, pk, col) DO UPDATE SET hlc = excluded.hlc, site = excluded.site, value = NULL WHERE excluded.hlc > deaddrop_cells.hlc`);
  for (const statement of settleVersions(table, PK, column, `value IS ${VALUE}`)) await db.run(statement);
  return true;
}
