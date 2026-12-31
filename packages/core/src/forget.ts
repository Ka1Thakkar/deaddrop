/**
 * Forgetting deletions. A deletion is otherwise kept forever, because a device
 * that was away may still hold the row and would bring it back. The rules that
 * make it safe were tried in `packages/sim/src/deletion-model.ts`, which
 * explains them. In short:
 *
 * - A device that has not completed a sync for `expireAfterMs` starts again from
 *   storage. What it never sent is kept for review (`deaddrop_unsent`), not sent.
 * - So deletions older than `waitMs` are known to every device that may still
 *   write. That time is the device's floor: it forgets deleted rows on which
 *   nothing depends, and refuses cells stamped before it.
 * - A new device starts from the snapshot with the highest floor, and a site
 *   leaves forgotten cells out of its checkpoints only once a snapshot with
 *   that floor has been visible for `delayMs`.
 */

import { DeaddropError } from "./errors.ts";
import { HLC_COUNTER_BITS } from "./hlc.ts";
import { datasetMarkerBytes, datasetMarkerKey, parseDatasetMarker, type Forgetting } from "./keys.ts";
import type { BlobStore, Clock, SqlDriver } from "./ports.ts";
import { EXISTS_COLUMN, isVersionOf, quoteText, runOf, tickAfter, versionColumn, type Schema } from "./schema.ts";

const DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_EXPIRE_AFTER_MS = 90 * DAY_MS;
export const DEFAULT_DELAY_MS = 7 * DAY_MS;

export interface EnableForgettingOptions {
  readonly store: BlobStore;
  readonly dataset: string;
  readonly clock: Clock;
  /** A device that has not completed a sync for this long starts again from storage (default 90 days). */
  readonly expireAfterMs?: number;
  /**
   * The longest that storage takes to show a file to every device, plus how
   * far apart their clocks may be (default 7 days). If it takes longer, a
   * deleted row can come back.
   */
  readonly delayMs?: number;
}

/**
 * Let every device of a dataset forget old deletions. First update the app on
 * every device, and let each sync once: older versions refuse to write to the
 * dataset from here on. It cannot be turned off or changed. Returns the settings in
 * force, which are the earlier ones if it was on already.
 */
export async function enableForgetting(options: EnableForgettingOptions): Promise<Forgetting> {
  const { store, dataset, clock, expireAfterMs = DEFAULT_EXPIRE_AFTER_MS, delayMs = DEFAULT_DELAY_MS } = options;
  for (const [name, value] of Object.entries({ expireAfterMs, delayMs })) {
    if (!Number.isSafeInteger(value) || value < 1) throw new DeaddropError("DEADDROP_SCHEMA", `${name} must be a positive whole number of milliseconds`);
  }
  const key = datasetMarkerKey(dataset);
  const marker = await store.get(key);
  if (!marker) throw new DeaddropError("DEADDROP_DATASET", `There is no dataset ${dataset} yet, or it is not visible here`);
  const info = parseDatasetMarker(marker, dataset);
  if (info.forgetting) return info.forgetting;
  const forgetting = { expireAfterMs, delayMs, since: Math.floor(clock.now()) };
  await store.put(key, datasetMarkerBytes(dataset, { ...info, forgetting }));
  return forgetting;
}

/** How old a deletion must be. Within it, every device either learns of the deletion or expires, twice over. */
export function waitMs({ expireAfterMs, delayMs }: Forgetting): number {
  return 2 * (expireAfterMs + delayMs) + delayMs;
}

/** The first stamp of a millisecond, as SQL text. */
export const stampAt = (ms: number): string => String(BigInt(ms) << HLC_COUNTER_BITS);

const IS_MARK = (alias: string) => `(instr(${alias}.col, '!') > 0 AND ${alias}.value IS NULL)`;

/**
 * Drop staged cells from before the floor: this device knew them all, so one it
 * does not hold was forgotten. Except marks of rows it holds, which carry the
 * time of the value they settle, however old.
 */
export function refuseSql(floor: number): string {
  const held = ["deaddrop_cells", "deaddrop_parked"].map((source) => `EXISTS (SELECT 1 FROM ${source} e WHERE e.tbl = i.tbl AND e.pk = i.pk AND e.col = '${EXISTS_COLUMN}')`).join(" OR ");
  return `DELETE FROM temp.deaddrop_incoming AS i WHERE i.hlc < ${stampAt(floor)} AND NOT (${IS_MARK("i")} AND (${held}));`;
}

/**
 * Forget the deleted rows from before `floor` on which nothing depends: the
 * whole row is that old, has no count, no value up for review, no live row that
 * names it as its parent, nor one changed since, which a write still on its way
 * may bring back, and nothing of it was settled since. Call inside a
 * transaction. Returns how many.
 */
export async function forgetRows(db: SqlDriver, schema: Schema, floor: number): Promise<number> {
  const stamp = stampAt(floor);
  // What this app version does not know may depend on any row.
  const [unknown] = await db.all(`SELECT EXISTS (SELECT 1 FROM deaddrop_parked)
    OR EXISTS (SELECT 1 FROM deaddrop_columns WHERE active = 0 AND tbl NOT IN (${Object.keys(schema).map(quoteText).join(", ")})) AS any`);
  if (unknown!["any"] !== 0n) return 0;
  await db.exec(settleCustomSql(schema, stamp));
  const row = (alias: string) => `${alias}.tbl = d.tbl AND ${alias}.pk = d.pk`;
  await db.exec(`CREATE TEMP TABLE IF NOT EXISTS deaddrop_forget (tbl TEXT NOT NULL, pk NOT NULL, PRIMARY KEY (tbl, pk)) WITHOUT ROWID;
    DELETE FROM temp.deaddrop_forget;
    INSERT INTO temp.deaddrop_forget (tbl, pk) SELECT d.tbl, d.pk FROM deaddrop_cells d
      WHERE d.col = '${EXISTS_COLUMN}' AND d.value = 0 AND d.hlc < ${stamp}
        AND NOT EXISTS (SELECT 1 FROM deaddrop_cells c WHERE ${row("c")} AND (c.hlc >= ${stamp}
          OR (instr(c.col, '+') > 0 AND c.value IS NOT 0) OR (instr(c.col, '!') > 0 AND c.value IS NOT NULL)))
        AND NOT EXISTS (SELECT 1 FROM deaddrop_cells r JOIN deaddrop_cells w ON ${row("w")} AND w.col = substr(r.col, 1, length(r.col) - 1)
          WHERE ${row("r")} AND substr(r.col, -1) = '^' AND w.value IS NOT NULL
            AND NOT EXISTS (SELECT 1 FROM deaddrop_cells m WHERE ${row("m")} AND m.col = w.col || '!' || r.value || '.' || w.site AND m.hlc > w.hlc))
        AND NOT EXISTS (SELECT 1 FROM deaddrop_settled s WHERE ${row("s")} AND s.at >= ${floor})
        AND NOT EXISTS (SELECT 1 FROM deaddrop_dirty q WHERE ${row("q")});`);
  for (const [table, spec] of Object.entries(schema)) {
    if (!spec.parent) continue;
    const parent = quoteText(spec.parent.table);
    await db.exec(`DELETE FROM temp.deaddrop_forget WHERE tbl = ${parent} AND EXISTS (SELECT 1 FROM temp.deaddrop_forget WHERE tbl = ${parent})
      AND pk IN (SELECT p.value FROM deaddrop_cells p WHERE p.tbl = ${quoteText(table)} AND p.col = ${quoteText(spec.parent.column)} AND p.value IS NOT NULL
        AND EXISTS (SELECT 1 FROM deaddrop_cells e WHERE e.tbl = p.tbl AND e.pk = p.pk AND (e.hlc >= ${stamp} OR (e.col = '${EXISTS_COLUMN}' AND e.value = 1))));`);
  }
  const [found] = await db.all("SELECT count(*) AS n FROM temp.deaddrop_forget");
  await db.exec(`DELETE FROM deaddrop_cells WHERE (tbl, pk) IN (SELECT tbl, pk FROM temp.deaddrop_forget);
    DELETE FROM deaddrop_settled WHERE at < ${floor};`);
  return Number(found!["n"]);
}

/**
 * Settle what is left of `custom` columns in rows deleted before `stamp`: their
 * concurrent values are for a resolver, so no user is asked about them. Not
 * just forget them: if the row is inserted again, a device that did not forget
 * yet would still let its resolver choose the old value. The marks go out, and
 * the row is forgotten once they are old as well. All devices write the same ones.
 */
function settleCustomSql(schema: Schema, stamp: string): string {
  const deleted = (alias: string) => `EXISTS (SELECT 1 FROM deaddrop_cells d WHERE d.tbl = ${alias}.tbl AND d.pk = ${alias}.pk AND d.col = '${EXISTS_COLUMN}' AND d.value = 0 AND d.hlc < ${stamp})`;
  return Object.entries(schema).flatMap(([table, spec]) => Object.entries(spec.columns).filter(([, policy]) => policy.kind === "custom").flatMap(([column]) => {
    const lost = `WHERE tbl = ${quoteText(table)} AND ${isVersionOf("col", column)} AND value IS NOT NULL AND hlc < ${stamp} AND ${deleted("deaddrop_cells")}`;
    const name = versionColumn(column, "r.value", "w.site");
    const current = `FROM deaddrop_cells w JOIN deaddrop_cells r ON ${runOf("r", "w", column)}
      WHERE w.tbl = ${quoteText(table)} AND w.col = ${quoteText(column)} AND w.value IS NOT NULL AND w.hlc < ${stamp} AND ${deleted("w")}`;
    const unsettled = `AND NOT EXISTS (SELECT 1 FROM deaddrop_cells m WHERE m.tbl = w.tbl AND m.pk = w.pk AND m.col = ${name} AND m.hlc > w.hlc)`;
    return [
      `INSERT OR IGNORE INTO deaddrop_dirty (tbl, pk, col) SELECT tbl, pk, col FROM deaddrop_cells ${lost};`,
      `UPDATE deaddrop_cells SET hlc = ${tickAfter("hlc")}, value = NULL ${lost};`,
      `INSERT OR IGNORE INTO deaddrop_dirty (tbl, pk, col) SELECT w.tbl, w.pk, ${name} ${current} ${unsettled};`,
      `INSERT INTO deaddrop_cells (tbl, pk, col, hlc, site, value) SELECT w.tbl, w.pk, ${name}, ${tickAfter("w.hlc")}, w.site, NULL ${current} ${unsettled}
        ON CONFLICT (tbl, pk, col) DO UPDATE SET hlc = excluded.hlc, site = excluded.site, value = NULL WHERE excluded.hlc > deaddrop_cells.hlc;`,
    ];
  })).join("\n");
}

/**
 * Before a device starts again: put aside every change it never sent. Counters
 * keep only the part not sent. Bookkeeping cells say nothing to a user, except
 * a text of this device that lost and was still to be published.
 */
export const KEEP_UNSENT_SQL = `
INSERT INTO deaddrop_unsent (tbl, pk, col, kind, value, hlc)
SELECT c.tbl, c.pk,
  CASE WHEN instr(c.col, '!') > 0 THEN substr(c.col, 1, instr(c.col, '!') - 1) WHEN instr(c.col, '+') > 0 THEN substr(c.col, 1, instr(c.col, '+') - 1) ELSE c.col END,
  CASE WHEN c.col = '${EXISTS_COLUMN}' THEN iif(c.value = 0, 'deleted', 'inserted') WHEN instr(c.col, '+') > 0 THEN 'added' ELSE 'value' END,
  CASE WHEN c.col = '${EXISTS_COLUMN}' THEN NULL WHEN instr(c.col, '+') > 0 THEN c.value - coalesce(o.value, 0) ELSE c.value END,
  c.hlc
FROM deaddrop_dirty d CROSS JOIN deaddrop_cells c ON c.tbl = d.tbl AND c.pk = d.pk AND c.col = d.col
LEFT JOIN deaddrop_own o ON o.tbl = c.tbl AND o.pk = c.pk AND o.col = c.col
WHERE substr(c.col, -1) <> '^' AND NOT ${IS_MARK("c")} AND NOT (instr(c.col, '+') > 0 AND c.value = coalesce(o.value, 0))
ORDER BY c.tbl, c.pk, c.hlc;
`;

/** After it started again: drop what came true anyway. A new row is listed by its values, leaving out empty ones, or by itself if it has none. */
export const PRUNE_UNSENT_SQL = (() => {
  const alive = `EXISTS (SELECT 1 FROM deaddrop_cells e WHERE e.tbl = u.tbl AND e.pk = u.pk AND e.col = '${EXISTS_COLUMN}' AND e.value = 1)`;
  return `DELETE FROM deaddrop_unsent AS u WHERE u.kind = 'value' AND u.value IS NULL AND NOT ${alive}
      AND EXISTS (SELECT 1 FROM deaddrop_unsent v WHERE v.tbl = u.tbl AND v.pk = u.pk AND v.kind = 'inserted');
    DELETE FROM deaddrop_unsent AS u WHERE
    (u.kind = 'deleted' AND NOT ${alive})
    OR (u.kind = 'inserted' AND (${alive} OR EXISTS (SELECT 1 FROM deaddrop_unsent v WHERE v.tbl = u.tbl AND v.pk = u.pk AND v.kind IN ('value', 'added'))))
    OR (u.kind = 'value' AND ${alive} AND EXISTS (SELECT 1 FROM deaddrop_cells c WHERE c.tbl = u.tbl AND c.pk = u.pk AND c.col = u.col AND c.value IS u.value));`;
})();

/** Before a device starts again: rows of tables it does not register now, which it cannot check yet. */
export function keepStaleSql(schema: Schema): string {
  return `INSERT OR IGNORE INTO deaddrop_stale (tbl, pk) SELECT tbl, pk FROM deaddrop_cells
    WHERE col = '${EXISTS_COLUMN}' AND tbl NOT IN (${Object.keys(schema).map(quoteText).join(", ")});`;
}

/** Everything a database knows of its dataset, except what the user has yet to review. */
export const FORGET_ALL_SQL = ["cells", "dirty", "own", "applied", "ckpts", "written", "snaps", "floors", "republished", "vanished", "waiting", "parked", "settled", "unreadable"]
  .map((table) => `DELETE FROM deaddrop_${table};`).join("\n");

/**
 * Before a device joins: raise the stamps of what it wrote before to `ms`. It
 * may have been in use for long before it had storage, and others would refuse
 * stamps that old. It still loses to anything written since.
 * All of it is its own, though a restored copy may have written it under another site id.
 */
export function raiseStampsSql(ms: number): string {
  const stamp = stampAt(ms);
  return `UPDATE deaddrop_cells SET hlc = ${stamp} + ${IS_MARK("deaddrop_cells")}
      WHERE hlc < ${stamp} AND (tbl, pk, col) IN (SELECT tbl, pk, col FROM deaddrop_dirty);
    UPDATE deaddrop_site SET hlc = max(hlc, ${stamp} + 1) WHERE id = 1;`;
}

/**
 * The same for changes of a device that is up to date, but held back: those
 * from before `ms` that it never published. Not those of a row it knows to be
 * deleted, unless the deletion is one of them. A pending cell may also hold what
 * another site wrote since: that keeps its time, or it would win from what replaced
 * it. So does a value that lost after this site published it, and its mark: raised,
 * it would outrank the marks others made for it. `temp.deaddrop_held` has what was raised.
 */
export function raiseHeldBackSql(ms: number): { readonly any: string; readonly raise: string } {
  const stamp = stampAt(ms);
  const pending = (alias: string) => `EXISTS (SELECT 1 FROM deaddrop_dirty d WHERE d.tbl = ${alias}.tbl AND d.pk = ${alias}.pk AND d.col = ${alias}.col)
    AND NOT EXISTS (SELECT 1 FROM deaddrop_own o WHERE o.tbl = ${alias}.tbl AND o.pk = ${alias}.pk AND o.col = ${alias}.col AND o.hlc = ${alias}.hlc)`;
  const old = (alias: string) => `${alias}.hlc < ${stamp} AND ${pending(alias)}
    AND ${alias}.site = (SELECT site_id FROM deaddrop_site WHERE id = 1)
    AND NOT (instr(${alias}.col, '!') > 0 AND EXISTS (SELECT 1 FROM deaddrop_own o WHERE o.tbl = ${alias}.tbl AND o.pk = ${alias}.pk
      AND o.col = substr(${alias}.col, 1, instr(${alias}.col, '!') - 1) AND o.hlc + ${IS_MARK(alias)} >= ${alias}.hlc))
    AND NOT EXISTS (SELECT 1 FROM deaddrop_cells e WHERE e.tbl = ${alias}.tbl AND e.pk = ${alias}.pk AND e.col = '${EXISTS_COLUMN}' AND e.value = 0 AND NOT (${pending("e")}))`;
  return {
    any: `SELECT 1 FROM deaddrop_dirty q CROSS JOIN deaddrop_cells c ON c.tbl = q.tbl AND c.pk = q.pk AND c.col = q.col WHERE ${old("c")} LIMIT 1`,
    raise: `CREATE TEMP TABLE IF NOT EXISTS deaddrop_held (tbl TEXT NOT NULL, pk NOT NULL, col TEXT NOT NULL, PRIMARY KEY (tbl, pk, col)) WITHOUT ROWID;
      DELETE FROM temp.deaddrop_held;
      INSERT INTO temp.deaddrop_held SELECT c.tbl, c.pk, c.col FROM deaddrop_dirty q CROSS JOIN deaddrop_cells c ON c.tbl = q.tbl AND c.pk = q.pk AND c.col = q.col WHERE ${old("c")};
      UPDATE deaddrop_cells SET hlc = ${stamp} + ${IS_MARK("deaddrop_cells")} WHERE (tbl, pk, col) IN (SELECT tbl, pk, col FROM temp.deaddrop_held);
      UPDATE deaddrop_site SET hlc = max(hlc, ${stamp} + 1) WHERE id = 1;`,
  };
}

/** Leave forgotten cells out of this site's next checkpoint, up to a floor every device can see. */
export function dropOwnSql(floor: number): string {
  return `DELETE FROM deaddrop_own AS o WHERE ${forgottenOwn(floor)};`;
}

/** SQL condition: `o`, a cell this site published, was forgotten. */
export function forgottenOwn(floor: number): string {
  return `o.hlc < ${stampAt(floor)} AND NOT EXISTS (SELECT 1 FROM deaddrop_cells c WHERE c.tbl = o.tbl AND c.pk = o.pk AND c.col = o.col)`;
}
