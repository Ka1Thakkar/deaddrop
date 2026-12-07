/**
 * An independent, pure-TypeScript statement of the merge rules. The engine
 * merges with generated SQL; the simulator checks the result against this fold,
 * so a bug has to appear identically in both to go unnoticed.
 */

import { EXISTS_COLUMN, compareBytes, type Cell, type Schema, type SqlValue } from "@byob-sync/core";

const utf8 = new TextEncoder();

/** SQLite's ordering: NULL < numbers (equal ones: INTEGER < REAL) < TEXT (bytewise UTF-8) < BLOB (bytewise). */
export function compareSqlValues(a: SqlValue, b: SqlValue): number {
  const rank = (value: SqlValue) =>
    value === null ? 0 : typeof value === "bigint" || typeof value === "number" ? 1 : typeof value === "string" ? 2 : 3;
  const difference = rank(a) - rank(b);
  if (difference !== 0) return difference;
  if (a === null) return 0;
  if (rank(a) === 1) {
    const x = a as bigint | number;
    const y = b as bigint | number;
    if (x < y) return -1;
    if (x > y) return 1;
    // Equal numbers: REAL above INTEGER, so the storage class is deterministic too.
    return (typeof x === "number" ? 1 : 0) - (typeof y === "number" ? 1 : 0);
  }
  if (typeof a === "string") return compareBytes(utf8.encode(a), utf8.encode(b as string));
  return compareBytes(a as Uint8Array, b as Uint8Array);
}

/** Total order on stamps: (hlc, site, value). Positive when `a` wins. */
export function compareStamps(a: Cell, b: Cell): number {
  if (a.hlc !== b.hlc) return a.hlc > b.hlc ? 1 : -1;
  if (a.site !== b.site) return a.site > b.site ? 1 : -1;
  return compareSqlValues(a.value, b.value);
}

export function cellKey(cell: Pick<Cell, "table" | "pk" | "column">): string {
  return `${cell.table}\u0000${canonicalValue(cell.pk)}\u0000${cell.column}`;
}

/** Fold cells into the winning cell per (table, pk, column). Order of input does not matter. */
export function foldCells(cells: Iterable<Cell>): Map<string, Cell> {
  const winners = new Map<string, Cell>();
  for (const cell of cells) {
    const key = cellKey(cell);
    const current = winners.get(key);
    if (!current || compareStamps(cell, current) > 0) winners.set(key, cell);
  }
  return winners;
}

/**
 * Project winning cells into app rows: a row exists when its existence cell is
 * 1 and every registered column has a value. Returns canonical row strings per
 * table, sorted, comparable with `dumpTables`.
 */
export function projectRows(schema: Schema, winners: ReadonlyMap<string, Cell>): Record<string, string[]> {
  const result: Record<string, string[]> = {};
  for (const [table, spec] of Object.entries(schema)) {
    const rows: string[] = [];
    const columns = Object.keys(spec.columns);
    for (const cell of winners.values()) {
      if (cell.table !== table || cell.column !== EXISTS_COLUMN || cell.value !== 1n) continue;
      const values: SqlValue[] = [cell.pk];
      let complete = true;
      for (const column of columns) {
        const winner = winners.get(cellKey({ table, pk: cell.pk, column }));
        if (!winner) {
          complete = false;
          break;
        }
        values.push(winner.value);
      }
      if (complete) rows.push(canonicalRow(values));
    }
    result[table] = rows.sort();
  }
  return result;
}

export function canonicalValue(value: SqlValue): string {
  if (value === null) return "null";
  if (typeof value === "bigint") return `i:${value}`;
  if (typeof value === "number") return `r:${Object.is(value, -0) ? "-0" : String(value)}`;
  if (typeof value === "string") return `t:${JSON.stringify(value)}`;
  return `b:${[...value].map((byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}

export function canonicalRow(values: readonly SqlValue[]): string {
  return values.map(canonicalValue).join("|");
}
