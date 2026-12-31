/**
 * An independent, pure-TypeScript statement of the merge rules. The engine
 * merges with generated SQL; the simulator checks the result against this fold,
 * so a bug has to appear identically in both to go unnoticed.
 */

import { EXISTS_COLUMN, compareBytes, hlcPhysical, type Cell, type ColumnPolicy, type Schema, type SqlValue } from "@deaddrop-sync/core";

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

/** Whether `schema` says how to merge this cell; a device parks the others. */
export function isRegistered(schema: Schema, cell: Pick<Cell, "table" | "column">): boolean {
  const spec = Object.hasOwn(schema, cell.table) ? schema[cell.table] : undefined;
  if (!spec) return false;
  if (cell.column === EXISTS_COLUMN) return true;
  const [, name, mark] = /^([A-Za-z0-9_]+)([!^+]?)/.exec(cell.column) ?? [];
  const policy = name !== undefined && Object.hasOwn(spec.columns, name) ? spec.columns[name] : undefined;
  if (!policy) return false;
  if (policy.kind === "counter") return mark === "+";
  return mark === "" || ((mark === "^" || mark === "!") && tracksVersions(policy));
}

function tracksVersions(policy: ColumnPolicy): boolean {
  return policy.kind === "custom" || (policy.kind === "lww" && policy.preserve === true);
}

/** Every version-tracking column of a row: its newest value, and the live values other runs left. */
export interface Versions {
  readonly table: string;
  readonly pk: SqlValue;
  readonly column: string;
  readonly newest: Cell;
  /** The newest value's run, as `<run>.<site>`. */
  readonly run: string;
  readonly losers: readonly Cell[];
}

/**
 * The live versions of every preserve and custom column, from every cell ever
 * published, not only the winners. A run's cell is the greatest of its values
 * and its `c!<run>.<site>` cells, and it is live unless that is NULL.
 */
export function foldVersions(schema: Schema, cells: readonly Cell[]): Versions[] {
  const winners = foldCells(cells);
  const stamp = (cell: Cell, column: string) => `${cellKey({ ...cell, column })}\u0000${cell.hlc}\u0000${cell.site}`;
  const runs = new Map(cells.filter((cell) => cell.column.endsWith("^")).map((cell) => [stamp(cell, cell.column), cell.value]));
  const groups = new Map<string, Map<string, Cell>>();
  const add = (cell: Cell, column: string, run: string) => {
    const key = cellKey({ ...cell, column });
    const group = groups.get(key) ?? new Map<string, Cell>();
    groups.set(key, group);
    const current = group.get(run);
    if (!current || compareStamps(cell, current) > 0) group.set(run, cell);
  };
  for (const cell of cells) {
    if (!isRegistered(schema, cell)) continue;
    const [column, run] = cell.column.split("!") as [string, string?];
    const policy = schema[cell.table]!.columns[column];
    if (!policy || !tracksVersions(policy)) continue;
    if (run !== undefined) add(cell, column, run);
    else add(cell, column, `${String(runs.get(stamp(cell, `${column}^`)))}.${cell.site}`);
  }
  const result: Versions[] = [];
  for (const [key, group] of groups) {
    const newest = winners.get(key);
    if (!newest) continue;
    const run = `${String(runs.get(stamp(newest, `${newest.column}^`)))}.${newest.site}`;
    const losers = [...group].filter(([name, cell]) => name !== run && cell.value !== null).map(([, cell]) => cell);
    result.push({ table: newest.table, pk: newest.pk, column: newest.column, newest, run, losers });
  }
  return result;
}

/** What `SyncEngine.conflicts` must list, as sorted `table/pk/column/value` strings. */
export function expectedConflicts(schema: Schema, cells: readonly Cell[]): string[] {
  const winners = foldCells(cells);
  const found = new Set<string>();
  for (const { table, pk, column, newest, run, losers } of foldVersions(schema, cells)) {
    if (schema[table]!.columns[column]!.kind !== "lww") continue;
    const alive = winners.get(cellKey({ table, pk, column: EXISTS_COLUMN }))?.value;
    if (alive === undefined) continue;
    const mark = winners.get(cellKey({ table, pk, column: `${column}!${run}` }));
    const unseen = alive === 0n && newest.value !== null && !(mark && mark.hlc > newest.hlc);
    for (const cell of unseen ? [...losers, newest] : losers) {
      if (alive === 1n && canonicalValue(cell.value) === canonicalValue(newest.value)) continue;
      found.add([table, canonicalValue(pk), column, canonicalValue(cell.value)].join("/"));
    }
  }
  return [...found].sort();
}

/**
 * Project cells into app rows. A row exists when its existence cell is 1 and
 * every `required` column has a cell. A column no cell was written for has its
 * default. Returns canonical row strings per table, sorted.
 *
 * A row whose parent is unknown is in `orphans` instead: a device shows it if
 * it wrote the row or already showed it, and otherwise waits for the parent.
 */
export function projectRows(schema: Schema, cells: readonly Cell[], defaults: Readonly<Record<string, SqlValue>> = {}, required: readonly string[] = []): { rows: Record<string, string[]>; orphans: Record<string, string[]> } {
  const winners = foldCells(cells);
  const versions = new Map(foldVersions(schema, cells).map((entry) => [cellKey(entry), entry]));
  const result: Record<string, string[]> = {};
  const orphans: Record<string, string[]> = {};
  for (const [table, spec] of Object.entries(schema)) {
    const rows: string[] = [];
    const waiting: string[] = [];
    for (const { pk } of [...winners.values()].filter((cell) => cell.table === table && cell.column === EXISTS_COLUMN && cell.value === 1n)) {
      const parent = spec.parent && winners.get(cellKey({ table, pk, column: spec.parent.column }))?.value;
      const orphan = spec.parent && parent != null && !winners.has(cellKey({ table: spec.parent.table, pk: parent, column: EXISTS_COLUMN }));
      if (Object.keys(spec.columns).some((column) => required.includes(`${table}.${column}`) && !winners.has(cellKey({ table, pk, column })))) continue;
      const values = Object.entries(spec.columns).map(([column, policy]): SqlValue => {
        const key = cellKey({ table, pk, column });
        if (policy.kind === "counter") {
          return [...winners.values()].filter((cell) => cell.table === table && canonicalValue(cell.pk) === canonicalValue(pk) && cell.column.startsWith(`${column}+`))
            .reduce((sum, cell) => sum + (cell.value as bigint), 0n);
        }
        const winner = winners.get(key);
        if (!winner) return defaults[`${table}.${column}`] ?? null;
        const live = policy.kind === "custom" ? versions.get(key) : undefined;
        if (policy.kind !== "custom" || !live || live.losers.length === 0) return winner.value;
        const choices = [...live.losers, ...(winner.value === null ? [] : [winner])].sort(compareStamps)
          .map((cell) => ({ value: cell.value, writtenAt: hlcPhysical(cell.hlc), site: cell.site }));
        return choices.reduce((a, b) => policy.resolve(a, b)).value;
      });
      (orphan ? waiting : rows).push(canonicalRow([pk, ...values]));
    }
    result[table] = rows.sort();
    orphans[table] = waiting.sort();
  }
  return { rows: result, orphans };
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
