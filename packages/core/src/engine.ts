/**
 * The sync engine. It keeps no state in memory between calls: everything
 * lives in the app's SQLite database or in storage. A crash or a thrown fault
 * at any await is therefore equivalent to stopping the process at that point,
 * which is exactly what the simulator exercises.
 *
 * Storage layout:
 *
 * ```text
 * deaddrop/v1/<dataset>/dataset.cbor
 * deaddrop/v1/<dataset>/keys/<keyId>.cbor
 * deaddrop/v1/<dataset>/sites/<siteId>/seg/<seq:012>-<hash16>.seg
 * deaddrop/v1/<dataset>/sites/<siteId>/ckpt/<seq:012>-<hash16>.ckpt
 * deaddrop/v1/<dataset>/sites/<siteId>/snap/<seq:012>-<hash16>.snap
 * ```
 *
 * Each site writes only under its own `sites/<siteId>/`, never rewrites a
 * file, and deletes only its own files that a checkpoint covers, so no
 * storage-level locking or compare-and-swap is ever needed.
 */

import { validateKeyring, type Keyring } from "./crypto.ts";
import { checkKeyring, datasetMarkerBytes, datasetMarkerKey, datasetRoot, parseDatasetMarker, type Forgetting } from "./keys.ts";
import { DeaddropError, type DeaddropErrorCode } from "./errors.ts";
import { forEachLimit, parseKey, type ParsedKey } from "./files.ts";
import type { BlobStore, Clock, Random, SqlDriver, SqlRow, SqlValue } from "./ports.ts";
import {
  DEADDROP_TABLES_SQL,
  EXISTS_COLUMN,
  INCOMING_TABLE_SQL,
  NOW_MS_SQL,
  STAMP_SQL,
  backfillColumnSql,
  backfillSql,
  isContributionTo,
  policyName,
  quoteIdentifier,
  quoteText,
  runColumn,
  runOf,
  tickAfter,
  tracksVersions,
  triggersSql,
  validateSchema,
  versionColumn,
  type ColumnShape,
  type Schema,
  type TableSpec,
  type TestHooks,
} from "./schema.ts";
import { listConflicts, settleConflict, settleUnsent, type Conflict } from "./conflicts.ts";
import { DEFAULT_DELAY_MS, FORGET_ALL_SQL, KEEP_UNSENT_SQL, PRUNE_UNSENT_SQL, dropOwnSql, forgetRows, forgottenOwn, keepStaleSql, raiseHeldBackSql, raiseStampsSql, refuseSql, stampAt, waitMs } from "./forget.ts";
import { foldSql, mergeIncoming, mergePlan, parentsArrived, projectAgain, recheckWaiting, releaseWaiting, sweepRows, type MergePlan, type ResolverErrors } from "./merge.ts";
import { encodeCbor } from "./cbor.ts";
import { MAX_SEGMENT_BYTES, decodeSegment, encodeSegment, toHex, type Cell, type Segment } from "./segment.ts";

export interface SyncOptions {
  readonly db: SqlDriver;
  /**
   * Where the dataset lives. Before opening a database with other storage,
   * copy the dataset there with `copyDataset`: into empty storage a device
   * writes only what it wrote itself, not what it received from others.
   */
  readonly store: BlobStore;
  readonly schema: Schema;
  /** Dataset id: every device that should share data uses the same one. */
  readonly dataset: string;
  readonly random: Random;
  /**
   * End-to-end encryption. When set, every segment this device writes is
   * sealed under `keyring.current`, and it accepts only sealed segments.
   * Every device of a dataset must use the same setting.
   */
  readonly keyring?: Keyring;
  /** Maximum cells per segment; a row's cells are never split across segments. */
  readonly maxCellsPerSegment?: number;
  /**
   * Largest file this device writes, in bytes (default and maximum: the 64 MiB
   * every reader accepts). Rows are packed into segments under it; a row
   * that cannot fit stays pending and is reported as `oversized`.
   */
  readonly maxSegmentBytes?: number;
  /** Write a checkpoint once this many of this site's segments are not yet covered by one (default 64). */
  readonly checkpointEvery?: number;
  /**
   * Write a bootstrap snapshot once this many files have been applied since
   * the last one (default 256). New devices start from a snapshot.
   */
  readonly snapshotEvery?: number;
  /**
   * Wall clock for compaction. Without one, checkpoints are still written
   * but no segment is ever deleted.
   */
  readonly clock?: Clock;
  /**
   * How long a checkpoint must have existed before the segments it covers
   * are deleted (default 7 days), so slow sync clients deliver it everywhere
   * first.
   */
  readonly compactAfterMs?: number;
  /** Simulator-only bug injection. */
  readonly testHooks?: TestHooks;
}

export interface PullResult {
  /** Segments and checkpoints merged into the local database. */
  readonly applied: number;
  /** Segments listed but not readable yet (absent, partial, or corrupt); retried next time. */
  readonly unreadable: number;
  /** Segments written by a newer format; left untouched until this app is upgraded. */
  readonly tooNew: number;
  /**
   * Segments refused for their encryption: plaintext in an encrypted dataset,
   * sealed when this device has no keyring, sealed under a key it does not
   * hold, or failing authentication. Retried next time, in case a key arrives.
   */
  readonly rejected: number;
  /** The snapshot this database started from, on its first pull. */
  readonly snapshot?: string;
  /**
   * Files this database applied that storage no longer has, with no newer
   * checkpoint of their writer to explain the deletion: storage rolled back
   * or lost them. Counted on every pull until a checkpoint explains them,
   * which their writer writes as soon as it notices. On a store that shows
   * new files late, it can briefly count files compaction deleted.
   */
  readonly vanished: number;
  /**
   * The first error (`DEADDROP_RESOLVER`) of every `custom` column whose resolver
   * failed in this pull, or in `openSync` before it. Those rows show the newest
   * value. The other values are kept, for a resolver that can handle them.
   */
  readonly resolverErrors?: readonly DeaddropError[];
  /** Set when this database was found to be a restored or cloned copy and took a new site id. */
  readonly newSiteId?: string;
  /**
   * Set when this device had not completed a sync for too long, in a dataset
   * that forgets deletions, and so started again from storage. How many of its
   * changes had not been sent: `conflicts()` lists them.
   */
  readonly restarted?: { readonly unsent: number };
}

/** What a pull ran into. `blocked`: files not merged that may still be, so the pull is not complete. */
interface Counts {
  applied: number;
  unreadable: number;
  tooNew: number;
  rejected: number;
  vanished: number;
  blocked: number;
}

const REJECTED_CODES: ReadonlySet<DeaddropErrorCode> = new Set(["DEADDROP_PLAINTEXT", "DEADDROP_KEY_REQUIRED", "DEADDROP_KEY_UNKNOWN", "DEADDROP_DECRYPT"]);

/** Not written by a device of this dataset, whatever happens next. */
const FORGED_CODES: ReadonlySet<DeaddropErrorCode> = new Set(["DEADDROP_PLAINTEXT", "DEADDROP_DECRYPT"]);

export interface FlushResult {
  readonly cells: number;
  /** Rows left pending because even alone they exceed the segment size limit. */
  readonly oversized?: number;
  readonly segment?: string;
  /** Set when this database was found to be a restored or cloned copy and took a new site id. */
  readonly newSiteId?: string;
  /** Key of the checkpoint written by this flush, if any. */
  readonly checkpoint?: string;
  /** Key of the snapshot written by this flush, if any. */
  readonly snapshot?: string;
  /** Files of this site deleted because a checkpoint or snapshot old enough replaces them. */
  readonly deleted?: number;
  /** Deleted rows forgotten: see `enableForgetting`. */
  readonly forgotten?: number;
  /** Set when this device first had to start again from storage: see `PullResult.restarted`. */
  readonly restarted?: PullResult["restarted"];
}

const DATASET_ID = /^[A-Za-z0-9_-]{1,64}$/;
const DEFAULT_MAX_CELLS = 50_000;
const DEFAULT_CHECKPOINT_EVERY = 64;
/** Storage requests a pull keeps in flight; every request is a network round trip on real backends. */
const FETCH_CONCURRENCY = 8;
const DELETE_CONCURRENCY = 8;
/** Staging for the cells a flush just wrote, so its bookkeeping is two statements, not two per cell. */
const FLUSHED_TABLE_SQL = `
CREATE TEMP TABLE IF NOT EXISTS deaddrop_flushed (
  tbl TEXT NOT NULL,
  pk NOT NULL,
  col TEXT NOT NULL,
  hlc INTEGER NOT NULL,
  site TEXT NOT NULL,
  value,
  PRIMARY KEY (tbl, pk, col)
);
DELETE FROM temp.deaddrop_flushed;
`;
const DEFAULT_SNAPSHOT_EVERY = 256;
const DEFAULT_COMPACT_AFTER_MS = 7 * 24 * 60 * 60 * 1000;

export function newId(random: Random): string {
  return toHex(random.bytes(16));
}

/** Register the schema, install deaddrop tables and triggers, and return the engine. */
export async function openSync(options: SyncOptions): Promise<SyncEngine> {
  validateSchema(options.schema);
  if (options.keyring) validateKeyring(options.keyring);
  if (options.maxSegmentBytes !== undefined && !(options.maxSegmentBytes >= 1024 && options.maxSegmentBytes <= MAX_SEGMENT_BYTES)) {
    throw new DeaddropError("DEADDROP_SCHEMA", `maxSegmentBytes must be between 1024 and ${MAX_SEGMENT_BYTES}`);
  }
  if (!DATASET_ID.test(options.dataset)) throw new DeaddropError("DEADDROP_DATASET", "Dataset id is invalid");
  const { db, schema } = options;
  let plan: MergePlan | undefined;
  const resolverErrors = new Map<string, DeaddropError>();
  await db.transaction(async () => {
    const upgraded = (await db.all("SELECT 1 FROM sqlite_master WHERE name = 'deaddrop_cells'")).length > 0
      && (await db.all("SELECT 1 FROM sqlite_master WHERE name = 'deaddrop_settled'")).length === 0;
    await db.exec(DEADDROP_TABLES_SQL);
    // An earlier version did not record when: it may have been just now.
    if (upgraded) await db.exec(`INSERT INTO deaddrop_settled (tbl, pk, at) SELECT DISTINCT tbl, pk, (SELECT ${NOW_MS_SQL} FROM deaddrop_site WHERE id = 1) FROM deaddrop_cells WHERE instr(col, '!') > 0 AND value IS NULL;`);
    const [site] = await db.all("SELECT dataset FROM deaddrop_site WHERE id = 1");
    if (site && site["dataset"] !== options.dataset) {
      throw new DeaddropError("DEADDROP_DATASET", "This database already syncs a different dataset");
    }
    if (!site) {
      await db.run("INSERT INTO deaddrop_site (id, dataset, site_id) VALUES (1, ?, ?)", [options.dataset, newId(options.random)]);
    }
    const shapes: Record<string, Readonly<Record<string, ColumnShape>>> = {};
    for (const [table, spec] of Object.entries(schema)) shapes[table] = await readTableShape(db, table, spec);
    plan = mergePlan(schema, options.testHooks, shapes);
    const added = await registerColumns(db, schema);
    await db.exec(INCOMING_TABLE_SQL);
    for (const [table, spec] of Object.entries(schema)) {
      await db.exec(triggersSql(table, spec, shapes[table]));
      await db.exec(backfillSql(table, spec));
      for (const column of added.get(table) ?? []) await db.exec(backfillColumnSql(table, spec, column, shapes[table]![column]!));
    }
    if (added.size > 0) collect(resolverErrors, await mergeParked(db, plan, added));
    const registered = `tbl IN (${Object.keys(schema).map(quoteText).join(", ")})`;
    if ((await db.all(`SELECT 1 FROM deaddrop_stale WHERE ${registered} LIMIT 1`)).length > 0) {
      // What storage held of these tables was parked and is merged now.
      collect(resolverErrors, await sweepRows(db, plan));
      await db.exec(`DELETE FROM deaddrop_stale WHERE ${registered};`);
    }
    collect(resolverErrors, await recheckWaiting(db, plan));
  });
  return new SyncEngine(options, plan!, resolverErrors);
}

/**
 * Record what this app version registers. Returns, per table, the columns that
 * were not registered before.
 */
async function registerColumns(db: SqlDriver, schema: Schema): Promise<Map<string, string[]>> {
  const known = new Map((await db.all("SELECT tbl, col, policy, active FROM deaddrop_columns"))
    .map((row) => [`${String(row["tbl"])}.${String(row["col"])}`, { policy: row["policy"], active: row["active"] === 1n }]));
  const added = new Map<string, string[]>();
  await db.run("UPDATE deaddrop_columns SET active = 0 WHERE active = 1");
  for (const [table, spec] of Object.entries(schema)) {
    for (const [column, policy] of Object.entries(spec.columns)) {
      const before = known.get(`${table}.${column}`);
      const name = policyName(policy);
      if (before && before.policy !== name) {
        throw new DeaddropError("DEADDROP_SCHEMA", `${table}.${column} already syncs as ${String(before.policy)}, not ${name}. Add a new column and copy the values over`);
      }
      if (!before?.active) added.set(table, [...(added.get(table) ?? []), column]);
      await db.run("INSERT OR REPLACE INTO deaddrop_columns (tbl, col, policy, active) VALUES (?, ?, ?, 1)", [table, column, name]);
    }
  }
  return added;
}

/** After an upgrade: merge what was parked, and show cells of columns that were registered once before. */
async function mergeParked(db: SqlDriver, plan: MergePlan, added: ReadonlyMap<string, readonly string[]>): Promise<ResolverErrors> {
  await db.exec(`INSERT INTO temp.deaddrop_incoming (tbl, pk, col, hlc, site, value) SELECT tbl, pk, col, hlc, site, value FROM deaddrop_parked;
    DELETE FROM deaddrop_parked;`);
  for (const [table, columns] of added) {
    for (const column of columns) {
      await db.exec(`INSERT INTO temp.deaddrop_incoming (tbl, pk, col, hlc, site, value) SELECT tbl, pk, col, hlc, site, value FROM deaddrop_cells
        WHERE tbl = ${quoteText(table)} AND (col IN (${quoteText(column)}, ${quoteText(runColumn(column))}) OR ${isContributionTo("col", column)});`);
    }
  }
  const [staged] = await db.all("SELECT count(*) AS n FROM temp.deaddrop_incoming");
  return staged!["n"] === 0n ? new Map() : mergeIncoming(db, plan);
}

function collect(into: Map<string, DeaddropError>, errors: ResolverErrors): void {
  for (const [column, error] of errors) if (!into.has(column)) into.set(column, error);
}

/** The largest literals SQLite allows as a column default. Anything else, like CURRENT_TIMESTAMP, may differ per device. */
const LITERAL_DEFAULT = /^(NULL|TRUE|FALSE|[+-]?(\d+(\.\d*)?|\.\d+)(e[+-]?\d+)?|x?'([^']|'')*')$/i;

async function readTableShape(db: SqlDriver, table: string, spec: TableSpec): Promise<Readonly<Record<string, ColumnShape>>> {
  const { pk } = spec;
  const columns = Object.keys(spec.columns);
  const info = await db.all(`SELECT name, type, pk, "notnull" AS not_null, dflt_value FROM pragma_table_info(?)`, [table]);
  if (info.length === 0) throw new DeaddropError("DEADDROP_SCHEMA", `Table ${table} does not exist`);
  const keyColumns = info.filter((row) => row["pk"] !== 0n);
  const keyType = String(keyColumns[0]?.["type"] ?? "").toUpperCase();
  if (keyColumns.length !== 1 || keyColumns[0]!["name"] !== pk || (keyType !== "TEXT" && keyType !== "BLOB")) {
    throw new DeaddropError("DEADDROP_SCHEMA", `Table ${table} needs a single TEXT or BLOB primary key named ${pk}`);
  }
  // SQLite allows NULL in these keys. Such a row can never sync, and the triggers refuse to change or delete it.
  const [keyless] = await db.all(`SELECT count(*) AS n FROM ${quoteIdentifier(table)} WHERE ${quoteIdentifier(pk)} IS NULL`);
  if (keyless!["n"] !== 0n) {
    // By the table they are on: a renamed table keeps its triggers, under their old names.
    const triggers = await db.all("SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND tbl_name = ? COLLATE NOCASE AND name GLOB 'deaddrop_*_a[iud]'", [table]);
    const synced = (await db.all("SELECT 1 FROM deaddrop_cells WHERE tbl = ? LIMIT 1", [table])).length > 0;
    const capture = (on: 0 | 1) => `run "UPDATE deaddrop_site SET capture = ${on};"`;
    const repair = "each of those rows a key that was never used before, or delete it";
    throw new DeaddropError("DEADDROP_SCHEMA", `Table ${table} has ${keyless!["n"]} rows without a primary key (${pk} is NULL). `
      + (triggers.length > 0 ? `In one transaction, ${capture(0)}, give ${repair}, and ${capture(1)}. ` : `Give ${repair}. `)
      + (synced && triggers.length < 3
        ? "Change nothing else in this table until openSync succeeds, as that would not sync"
        : "Change nothing else in those rows until openSync succeeds"));
  }
  const names = new Set(info.map((row) => row["name"]));
  for (const column of columns) {
    if (!names.has(column)) throw new DeaddropError("DEADDROP_SCHEMA", `Table ${table} has no column ${column}`);
  }
  for (const row of info) {
    const name = String(row["name"]);
    if (name !== pk && !columns.includes(name) && row["not_null"] !== 0n && row["dflt_value"] === null) {
      throw new DeaddropError("DEADDROP_SCHEMA", `Unsynced column ${table}.${name} must be nullable or have a default`);
    }
  }
  return Object.fromEntries(columns.map((column) => {
    const row = info.find((candidate) => candidate["name"] === column)!;
    const text = String(row["dflt_value"] ?? "NULL").trim();
    const literal = LITERAL_DEFAULT.test(text);
    if (spec.columns[column]!.kind === "counter" && (row["not_null"] === 0n || !/^[+-]?0$/.test(text))) {
      throw new DeaddropError("DEADDROP_SCHEMA", `Counter column ${table}.${column} must be declared NOT NULL DEFAULT 0`);
    }
    return [column, { default: literal ? text : "NULL", required: row["not_null"] !== 0n && (!literal || /^null$/i.test(text)) }];
  }));
}

export class SyncEngine {
  readonly #options: SyncOptions;
  readonly #root: string;
  readonly #plan: MergePlan;
  readonly #maxBytes: number;
  /** Not reported yet. */
  readonly #resolverErrors: Map<string, DeaddropError>;
  /** The current key id (or "" for plaintext) whose dataset check passed. */
  #checkedFor: string | undefined;
  /** Overlapping calls take turns: a sync the user asked for and one from a loop, say. */
  readonly #oneAtATime = taskQueue();
  /** When the last pull began, if it merged everything there was. */
  #pulledAt: number | undefined;
  /** That this device started again, until a call that succeeds has said so. */
  #restarted: PullResult["restarted"];
  /** Why the last pull could not read whether the dataset forgets deletions. */
  #settingsError: DeaddropError | undefined;
  /** The last pull knew of no such setting, and storage did not show `dataset.cbor`. */
  #settingsMissing = false;
  /** Storage lost the snapshot that accounts for forgotten deletions. */
  #floorLost = false;

  /** Use `openSync`, which prepares the database first. */
  constructor(options: SyncOptions, plan: MergePlan, resolverErrors: ResolverErrors = new Map()) {
    this.#options = { ...options, db: queueTransactions(options.db) };
    this.#root = datasetRoot(options.dataset);
    this.#plan = plan;
    this.#resolverErrors = new Map(resolverErrors);
    this.#maxBytes = options.maxSegmentBytes ?? MAX_SEGMENT_BYTES;
  }

  async siteId(): Promise<string> {
    return String((await this.#site())["site_id"]);
  }

  /** Pull, then flush, listing storage once for both. */
  async sync(): Promise<{ readonly pull: PullResult; readonly flush: FlushResult }> {
    return this.#oneAtATime(async () => {
      const { result, keys } = await this.#pull();
      const flush = await this.#flush(keys);
      return { pull: this.#withRestart(result), flush };
    });
  }

  /**
   * Values that `lww({ preserve: true })` columns kept for review, because
   * they lost to a concurrent edit or their row was deleted concurrently. And
   * changes of any column that this device could not send, because it was away
   * too long: see `Conflict.unsent`.
   */
  async conflicts(): Promise<Conflict[]> {
    return listConflicts(this.#options.db, this.#options.schema);
  }

  /**
   * Mark a conflict from `conflicts()` as dealt with, on every device. The
   * row is not changed: to use the losing value, write it to the row first.
   * Returns false if the conflict was no longer open. It may be called while
   * a sync runs, and does not wait for the network.
   */
  async resolveConflict(conflict: Pick<Conflict, "table" | "pk" | "column" | "value">): Promise<boolean> {
    const { db, schema } = this.#options;
    if (await db.transaction(() => settleUnsent(db, conflict))) return true;
    const spec = Object.hasOwn(schema, conflict.table) ? schema[conflict.table] : undefined;
    const policy = spec && Object.hasOwn(spec.columns, conflict.column) ? spec.columns[conflict.column] : undefined;
    if (!policy || policyName(policy) !== "preserve") {
      throw new DeaddropError("DEADDROP_SCHEMA", `${conflict.table}.${conflict.column} does not preserve conflicts`);
    }
    return db.transaction(() => settleConflict(db, conflict));
  }

  /**
   * Read everything this database has not merged yet: checkpoints first,
   * marking the segments each one covers as applied, then the remaining
   * segments.
   */
  async pull(): Promise<PullResult> {
    return this.#oneAtATime(async () => {
      const { result } = await this.#pull();
      // With nothing to send, that was a completed sync.
      if (this.#pulledAt !== undefined && (await this.#options.db.all("SELECT 1 FROM deaddrop_dirty LIMIT 1")).length === 0) await this.#noteSync(this.#pulledAt);
      return this.#withRestart(result);
    });
  }

  async #pull(): Promise<{ result: PullResult; keys: readonly string[] }> {
    const { db, store } = this.#options;
    const sitesPrefix = `${this.#root}/sites/`;
    this.#pulledAt = undefined;
    const startedAt = await this.#now();
    const [keys, settings] = await Promise.all([store.list(sitesPrefix), this.#forgetting()]);
    const forgetting = settings ?? await this.#requireSettings(keys, startedAt);
    const standing = forgetting ? await this.#standing(forgetting, startedAt) : "member";
    if (standing === "expired") return { result: await this.#startAgain(keys, startedAt), keys };
    // Before merging: what a copy wrote under the old site id must not meet
    // what the original wrote under it since.
    const newSiteId = await this.#rotateIfCopied(keys);
    const applied = new Set((await db.all("SELECT key FROM deaddrop_applied")).map((row) => String(row["key"])));
    const candidates = keys
      .map((key) => parseKey(sitesPrefix, key))
      .filter((candidate): candidate is ParsedKey => candidate !== undefined && !applied.has(candidate.key))
      .sort((a, b) => (a.site < b.site ? -1 : a.site > b.site ? 1 : a.seq - b.seq));
    const counts: Counts = { applied: 0, unreadable: 0, tooNew: 0, rejected: 0, vanished: 0, blocked: 0 };
    const joining = standing === "new" ? { raiseTo: startedAt - forgetting!.expireAfterMs, at: startedAt } : undefined;
    const snapshot = applied.size === 0 || joining ? await this.#bootstrap(candidates, applied, counts, joining) : undefined;
    // Fetch and verify up to FETCH_CONCURRENCY files ahead, but apply them
    // one at a time, in order: checkpoints first, then the segments they
    // do not cover.
    const checkpoints = candidates.filter((candidate) => candidate.kind === "ckpt" && !applied.has(candidate.key));
    await inOrder(checkpoints, FETCH_CONCURRENCY, (checkpoint) => this.#read(checkpoint, counts), async (checkpoint, segment) => {
      if (!segment) return;
      const covered = (segment.covers ?? []).map((name) => `${sitesPrefix}${checkpoint.site}/seg/${name}`);
      await this.#apply(segment, checkpoint.key, covered);
      for (const key of [checkpoint.key, ...covered]) applied.add(key);
      counts.applied += 1;
    });
    const segments = candidates.filter((candidate) => candidate.kind === "seg" && !applied.has(candidate.key));
    await inOrder(segments, FETCH_CONCURRENCY, (candidate) => this.#read(candidate, counts), async (candidate, segment) => {
      if (!segment) return;
      await this.#apply(segment, candidate.key);
      applied.add(candidate.key);
      counts.applied += 1;
    });
    if (await parentsArrived(db)) {
      await db.transaction(async () => {
        collect(this.#resolverErrors, await releaseWaiting(db, this.#plan));
      });
    }
    counts.vanished = await this.#reconcileApplied(keys, applied);
    if (forgetting) await this.#noteFloorLoss(keys, forgetting);
    return { result: this.#pulled(startedAt, counts, { ...(snapshot ? { snapshot } : {}), ...(newSiteId ? { newSiteId } : {}) }), keys };
  }

  /** The result of a pull that began at `startedAt`. */
  #pulled(startedAt: number, { blocked, ...counts }: Counts, more: Partial<PullResult>): PullResult {
    if (blocked === 0) this.#pulledAt = startedAt;
    const resolverErrors = [...this.#resolverErrors.values()];
    this.#resolverErrors.clear();
    return { ...counts, ...(resolverErrors.length > 0 ? { resolverErrors } : {}), ...more };
  }

  /** The time the capture triggers go by. */
  async #now(): Promise<number> {
    return Number((await this.#options.db.all(`SELECT ${NOW_MS_SQL} AS now FROM deaddrop_site WHERE id = 1`))[0]!["now"]);
  }

  /** `encrypted`: what the dataset said along with the settings. */
  async #life(): Promise<{ syncedAt?: number; floor?: number; forgetting?: Forgetting; encrypted?: boolean; announced?: string; checkedAt?: number }> {
    const [row] = await this.#options.db.all("SELECT synced_at, floor, expire_ms, delay_ms, since, encrypted, announced, checked_at FROM deaddrop_life WHERE id = 1");
    const { synced_at: syncedAt, floor, expire_ms: expire, delay_ms: delay, since, encrypted, announced, checked_at: checkedAt } = row!;
    return {
      ...(syncedAt !== null ? { syncedAt: Number(syncedAt) } : {}),
      ...(floor !== null ? { floor: Number(floor) } : {}),
      ...(announced !== null ? { announced: String(announced) } : {}),
      ...(checkedAt !== null ? { checkedAt: Number(checkedAt) } : {}),
      ...(encrypted !== null ? { encrypted: encrypted === 1n } : {}),
      ...(expire !== null ? { forgetting: { expireAfterMs: Number(expire), delayMs: Number(delay), since: Number(since) } } : {}),
    };
  }

  /**
   * How this dataset forgets deletions, if it does. Every device that knows
   * puts it back when storage lost it: a new device that does not see
   * `dataset.cbor` yet may have written another.
   */
  async #forgetting(): Promise<Forgetting | undefined> {
    const { db, store, dataset } = this.#options;
    this.#settingsError = undefined;
    const { forgetting: known, encrypted } = await this.#life();
    const marker = await store.get(datasetMarkerKey(dataset));
    this.#settingsMissing = !marker && !known;
    // Should it go missing again, the wait starts anew.
    if (marker && (await db.all("SELECT 1 FROM deaddrop_unreadable WHERE key = ?", [datasetMarkerKey(dataset)])).length > 0) {
      await db.run("DELETE FROM deaddrop_unreadable WHERE key IN (?, ?)", [datasetMarkerKey(dataset), `${datasetMarkerKey(dataset)}#again`]);
    }
    if (!marker) {
      if (known) await store.put(datasetMarkerKey(dataset), datasetMarkerBytes(dataset, { encrypted: encrypted!, forgetting: known }));
      return known;
    }
    try {
      const info = parseDatasetMarker(marker, dataset);
      const { forgetting } = info;
      if (!forgetting && known) await store.put(datasetMarkerKey(dataset), datasetMarkerBytes(dataset, { ...info, forgetting: known }));
      if (!forgetting || known) return known;
      await db.run("UPDATE deaddrop_life SET expire_ms = ?, delay_ms = ?, since = ?, encrypted = ? WHERE id = 1", [forgetting.expireAfterMs, forgetting.delayMs, forgetting.since, info.encrypted ? 1 : 0].map(BigInt));
      return forgetting;
    } catch (error) {
      if (!(error instanceof DeaddropError)) throw error;
      // Reading on is harmless. Writing is not, if this device should have expired.
      if (!known) this.#settingsError = error;
      return known;
    }
  }

  /**
   * Storage holds a dataset, but not (yet) whether it forgets deletions. A
   * device with data of its own that is new, or was away for long, then cannot
   * know whether others would refuse its changes, or whether it holds rows they
   * forgot. So it waits, but for a missing file not forever: every other device
   * may be gone.
   */
  async #requireSettings(keys: readonly string[], now: number): Promise<Forgetting | undefined> {
    const { db, dataset } = this.#options;
    const unknown = () => this.#settingsMissing || this.#settingsError !== undefined;
    if (!unknown() || !keys.some((key) => parseKey(`${this.#root}/sites/`, key))) return undefined;
    const { syncedAt } = await this.#life();
    if (syncedAt !== undefined && now - syncedAt <= DEFAULT_DELAY_MS) return undefined;
    if ((await db.all("SELECT 1 FROM deaddrop_cells LIMIT 1")).length === 0) return undefined;
    // The first files of a dataset may have appeared after it was looked for.
    const forgetting = await this.#forgetting();
    if (!unknown()) return forgetting;
    if (this.#settingsError && this.#settingsError.code !== "DEADDROP_FORMAT") throw this.#settingsError;
    if (this.#settingsMissing) {
      const missingFor = await this.#unreadableFor(datasetMarkerKey(dataset));
      if (missingFor > DEFAULT_DELAY_MS) {
        // If it was missing that long ago, it may well have been there in between: wait once more, but only once.
        if (missingFor <= 3 * DEFAULT_DELAY_MS || (await this.#unreadableFor(`${datasetMarkerKey(dataset)}#again`)) > DEFAULT_DELAY_MS) return undefined;
      }
    }
    throw new DeaddropError("DEADDROP_NOT_READY", `Storage has files of dataset ${dataset}, but its dataset.cbor ${this.#settingsMissing ? "is not visible" : "cannot be read"} yet`);
  }

  /**
   * In a dataset that forgets deletions: is this device up to date enough to
   * merge and write (`member`), was nothing it holds ever sent or received (`new`), or was it away too long, so that it may hold deleted rows (`expired`)?
   */
  async #standing({ expireAfterMs }: Forgetting, now: number): Promise<"member" | "new" | "expired"> {
    const { db } = this.#options;
    const { syncedAt, floor } = await this.#life();
    if (syncedAt !== undefined && (now - syncedAt <= expireAfterMs || this.#options.testHooks?.neverExpire)) {
      if (floor === undefined) await db.run("UPDATE deaddrop_life SET floor = 0 WHERE id = 1");
      return "member";
    }
    // It was away too long, never completed a sync, or none since the app was updated.
    const [known] = await db.all(`SELECT EXISTS (SELECT 1 FROM deaddrop_applied)
      OR EXISTS (SELECT 1 FROM deaddrop_cells c WHERE NOT EXISTS (SELECT 1 FROM deaddrop_dirty d WHERE d.tbl = c.tbl AND d.pk = c.pk AND d.col = c.col)) AS any`);
    return known!["any"] === 0n ? "new" : "expired";
  }

  /**
   * This device was away too long: replace all it holds by what storage holds,
   * in one transaction, as a new site. Nothing it had not sent is sent; that
   * is kept for review. Reads everything into memory first, so that a file
   * that is missing or unreadable changes nothing.
   */
  async #startAgain(keys: readonly string[], startedAt: number): Promise<PullResult> {
    const { db, random } = this.#options;
    const sitesPrefix = `${this.#root}/sites/`;
    const candidates = keys.map((key) => parseKey(sitesPrefix, key)).filter((candidate) => candidate !== undefined);
    const counts: Counts = { applied: 0, unreadable: 0, tooNew: 0, rejected: 0, vanished: 0, blocked: 0 };
    const start = await this.#readSnapshot(candidates, counts);
    const done = new Set(start?.covered);
    const files: { key: string; segment: Segment; covered: readonly string[] }[] = [];
    for (const kind of ["ckpt", "seg"] as const) {
      const wanted = candidates.filter((candidate) => candidate.kind === kind && !done.has(candidate.key));
      await inOrder(wanted, FETCH_CONCURRENCY, (candidate) => this.#read(candidate, counts), async ({ key, site }, segment) => {
        if (!segment) return;
        const covered = (segment.covers ?? []).map((name) => `${sitesPrefix}${site}/seg/${name}`);
        files.push({ key, segment, covered });
        for (const coveredKey of covered) done.add(coveredKey);
      });
    }
    if (counts.blocked > 0 || (!start && files.length === 0)) {
      throw new DeaddropError("DEADDROP_NOT_READY", `This device was away too long and must start again from storage, which ${counts.blocked > 0 ? `has ${counts.blocked} files it cannot read yet` : "is empty"}`);
    }
    const newSiteId = newId(random);
    const unsent = await db.transaction(async () => {
      await db.exec(`${this.#options.testHooks?.dropUnsent ? "" : KEEP_UNSENT_SQL}\n${keepStaleSql(this.#options.schema)}\n${FORGET_ALL_SQL}`);
      await db.run("UPDATE deaddrop_site SET site_id = ?, last_seq = 0, own_seq = 0, snap_seq = 0, snap_applied = applied_total WHERE id = 1", [newSiteId]);
      await db.run("UPDATE deaddrop_life SET floor = NULL, synced_at = ? WHERE id = 1", [BigInt(startedAt)]);
      if (start) await this.#merge(start.segment, start.key, start.covered);
      await db.run("UPDATE deaddrop_life SET floor = ? WHERE id = 1", [BigInt(start?.segment.floor ?? 0)]);
      for (const { segment, key, covered } of files) await this.#merge(segment, key, covered);
      collect(this.#resolverErrors, await sweepRows(db, this.#plan));
      await db.exec(PRUNE_UNSENT_SQL);
      return Number((await db.all("SELECT count(*) AS n FROM deaddrop_unsent"))[0]!["n"]);
    });
    this.#restarted = { unsent };
    counts.applied = files.length + (start ? 1 : 0);
    return this.#pulled(startedAt, counts, { ...(start ? { snapshot: start.key } : {}), newSiteId });
  }

  /**
   * Compare the applied files with `listed`. Missing files that a checkpoint
   * this database applied explains (compaction only deletes files below a
   * checkpoint) are dropped from deaddrop_applied, so it stays as small as
   * storage. Missing files nothing explains are vanished: counted, after a
   * read confirms each (a listing can miss files that exist), and
   * remembered once confirmed. Returns the vanished count.
   */
  async #reconcileApplied(listed: readonly string[], applied: ReadonlySet<string>): Promise<number> {
    const { db, store } = this.#options;
    const sitesPrefix = `${this.#root}/sites/`;
    const present = new Set(listed);
    // The two newest checkpoints known per site: a lost checkpoint is explained
    // by another one at least as new, such as its writer's repair.
    const newest = new Map<string, { key: string; seq: number }[]>();
    for (const key of new Set([...listed, ...applied])) {
      const parsed = parseKey(sitesPrefix, key);
      if (parsed?.kind !== "ckpt") continue;
      const top = [...(newest.get(parsed.site) ?? []), { key, seq: parsed.seq }].sort((x, y) => y.seq - x.seq);
      newest.set(parsed.site, top.slice(0, 2));
    }
    const suspects: string[] = [];
    const prunable: string[] = [];
    for (const key of applied) {
      if (present.has(key)) continue;
      const parsed = parseKey(sitesPrefix, key);
      // A snapshot is only read by an empty database; one that is gone is done with.
      if (parsed?.kind === "snap") prunable.push(key);
      if (!parsed || parsed.kind === "snap") continue;
      const other = (newest.get(parsed.site) ?? []).find((checkpoint) => checkpoint.key !== key);
      // A checkpoint takes the seq of the last segment it covers.
      if (other === undefined || other.seq < parsed.seq) {
        if (this.#options.testHooks?.pruneUnexplained) prunable.push(key);
        else suspects.push(key);
      } else if (applied.has(other.key) && present.has(other.key)) {
        // Only an explanation that stays: a missing checkpoint may be dropped too.
        prunable.push(key);
      }
    }
    for (let offset = 0; offset < prunable.length; offset += 100) {
      const chunk = prunable.slice(offset, offset + 100);
      await db.run(`DELETE FROM deaddrop_applied WHERE key IN (${chunk.map(() => "?").join(", ")})`, chunk);
    }
    const known = new Set((await db.all("SELECT key FROM deaddrop_vanished")).map((row) => String(row["key"])));
    const gone = suspects.filter((key) => known.has(key));
    const unconfirmed = suspects.filter((key) => !known.has(key));
    const confirmed = new Set<string>();
    await forEachLimit(unconfirmed, FETCH_CONCURRENCY, async (key) => {
      if ((await store.get(key)) === undefined) confirmed.add(key);
    });
    gone.push(...unconfirmed.filter((key) => confirmed.has(key)));
    if (gone.length !== known.size || gone.some((key) => !known.has(key))) {
      await db.transaction(async () => {
        await db.run("DELETE FROM deaddrop_vanished");
        for (const key of gone) await db.run("INSERT INTO deaddrop_vanished (key) VALUES (?)", [key]);
      });
    }
    return gone.length;
  }

  /**
   * A database that has applied nothing yet starts from a snapshot, and
   * records its frontier as applied. It also takes over the snapshot's floor,
   * even if it does not see yet that the dataset forgets deletions (`joining`).
   */
  async #bootstrap(candidates: readonly ParsedKey[], applied: Set<string>, counts: Counts, joining?: { raiseTo: number; at: number }): Promise<string | undefined> {
    const { db } = this.#options;
    const start = await this.#readSnapshot(candidates, counts);
    if (!start && !joining) return undefined;
    await db.transaction(async () => {
      if (joining) {
        await db.run("UPDATE deaddrop_life SET floor = NULL WHERE id = 1");
        await db.exec(raiseStampsSql(Math.max(0, joining.raiseTo)));
      }
      if (start) await this.#merge(start.segment, start.key, start.covered);
      if (joining) await db.run("UPDATE deaddrop_life SET floor = 0, synced_at = ? WHERE id = 1", [BigInt(joining.at)]);
      if (start?.segment.floor !== undefined) await db.run("UPDATE deaddrop_life SET floor = max(coalesce(floor, 0), ?) WHERE id = 1", [BigInt(start.segment.floor)]);
    });
    if (!start) return undefined;
    for (const key of [start.key, ...start.covered]) applied.add(key);
    counts.applied += 1;
    return start.key;
  }

  /**
   * The first readable snapshot, highest floor first, then newest. One with a
   * floor may not be passed over for one with a lower floor while it could
   * still become readable, or be replaced: others may have stopped publishing
   * the deletions that only it accounts for.
   */
  async #readSnapshot(candidates: readonly ParsedKey[], counts: Counts): Promise<{ key: string; segment: Segment; covered: readonly string[] } | undefined> {
    const sitesPrefix = `${this.#root}/sites/`;
    const snapshots = candidates.filter((candidate) => candidate.kind === "snap")
      .sort((a, b) => (b.floor ?? -1) - (a.floor ?? -1) || b.seq - a.seq || (a.key < b.key ? -1 : 1));
    let awaited: ParsedKey | undefined;
    const checkAwaited = (floor = -1) => {
      if (awaited && floor < awaited.floor!) throw new DeaddropError("DEADDROP_NOT_READY", `The snapshot a new device must start from cannot be read yet: ${awaited.key}`);
    };
    for (const snapshot of snapshots) {
      checkAwaited(snapshot.floor);
      const before = counts.blocked;
      const segment = await this.#read(snapshot, counts);
      if (segment) return { key: snapshot.key, segment, covered: (segment.frontier ?? []).map((entry) => sitesPrefix + entry) };
      if (snapshot.floor !== undefined && counts.blocked > before) awaited ??= snapshot;
      // Without a floor it is only a shortcut.
      counts.blocked = before;
    }
    checkAwaited();
    return undefined;
  }

  /** Will this file, which failed with `code`, never be readable, on any device? */
  async #isHopeless(code: DeaddropErrorCode, { key, floor }: ParsedKey): Promise<boolean> {
    if (FORGED_CODES.has(code)) return true;
    const { encrypted, forgetting } = await this.#life();
    if (code === "DEADDROP_KEY_REQUIRED") return encrypted === false;
    if (code !== "DEADDROP_FORMAT") return false;
    // After longer than storage takes to show a file, it will stay so, for everyone. But a
    // snapshot with a floor gets time to be replaced as well: see #noteFloorLoss.
    return (await this.#unreadableFor(key)) > (forgetting?.delayMs ?? DEFAULT_DELAY_MS) * (floor === undefined ? 1 : 2);
  }

  /** For how long this file has been unreadable here, from now on, in ms. */
  async #unreadableFor(key: string): Promise<number> {
    const { db } = this.#options;
    const now = await this.#now();
    await db.run("INSERT OR IGNORE INTO deaddrop_unreadable (key, at) VALUES (?, ?)", [key, BigInt(now)]);
    const [row] = await db.all("SELECT at FROM deaddrop_unreadable WHERE key = ?", [key]);
    return now - Number(row!["at"]);
  }

  /**
   * Fetch and verify one file. Count one that is absent or fails verification,
   * and return undefined. A failed fetch is thrown: storage refused or broke,
   * so the sync must fail, not pass as one with a file missing.
   */
  async #read(candidate: ParsedKey, counts: Counts): Promise<Segment | undefined> {
    const { db, store, dataset } = this.#options;
    const bytes = await store.get(candidate.key);
    try {
      if (!bytes) throw new DeaddropError("DEADDROP_FORMAT", "File is not visible yet");
      const expected = { dataset, site: candidate.site, name: candidate.name };
      let segment: Segment;
      try {
        segment = decodeSegment(bytes, expected, this.#options.keyring);
      } catch (error) {
        if (!(this.#options.testHooks?.acceptPlaintext && error instanceof DeaddropError && error.code === "DEADDROP_PLAINTEXT")) throw error;
        segment = decodeSegment(bytes, expected);
      }
      validateCells(segment.cells);
      return segment;
    } catch (error) {
      if (!(error instanceof DeaddropError)) throw error;
      if (!(await this.#isHopeless(error.code, candidate))) counts.blocked += 1;
      if (error.code === "DEADDROP_FORMAT_TOO_NEW") {
        counts.tooNew += 1;
      } else if (REJECTED_CODES.has(error.code)) {
        counts.rejected += 1;
      } else {
        counts.unreadable += 1;
        if (this.#options.testHooks?.markUnreadableApplied) {
          await db.run("INSERT OR IGNORE INTO deaddrop_applied (key) VALUES (?)", [candidate.key]);
        }
      }
      return undefined;
    }
  }

  /** Merge one segment or checkpoint in one transaction, recording it and the segments it covers as applied. */
  async #apply(segment: Segment, key: string, covered: readonly string[] = []): Promise<void> {
    await this.#options.db.transaction(() => this.#merge(segment, key, covered));
  }

  async #merge(segment: Segment, key: string, covered: readonly string[]): Promise<void> {
    const { db } = this.#options;
    await db.exec(INCOMING_TABLE_SQL);
    for (let offset = 0; offset < segment.cells.length; offset += 100) {
      const chunk = segment.cells.slice(offset, offset + 100);
      await db.run(
        `INSERT INTO temp.deaddrop_incoming (tbl, pk, col, hlc, site, value) VALUES ${chunk.map(() => "(?, ?, ?, ?, ?, ?)").join(", ")}`,
        chunk.flatMap((cell) => [cell.table, cell.pk, cell.column, cell.hlc, cell.site, cell.value]),
      );
    }
    const { floor } = await this.#life();
    if (floor && !this.#options.testHooks?.refuseNothing) await db.exec(refuseSql(floor));
    collect(this.#resolverErrors, await mergeIncoming(db, this.#plan));
    await db.run("INSERT OR IGNORE INTO deaddrop_applied (key) VALUES (?)", [key]);
    for (const coveredKey of covered) await db.run("INSERT OR IGNORE INTO deaddrop_applied (key) VALUES (?)", [coveredKey]);
    await db.run("DELETE FROM deaddrop_unreadable WHERE key = ?", [key]);
  }

  /**
   * Write every pending local change as one new immutable segment, write a
   * checkpoint when enough segments have accumulated, and delete this site's
   * files that an old enough checkpoint covers.
   */
  async flush(): Promise<FlushResult> {
    return this.#oneAtATime(async () => this.#withRestart(await this.#flush()));
  }

  #withRestart<T extends PullResult | FlushResult>(result: T): T {
    const restarted = this.#restarted;
    this.#restarted = undefined;
    return restarted ? { ...result, restarted } : result;
  }

  /** `listing`: the keys a pull just listed under `sites/`, reused for restore detection. */
  async #flush(listing?: readonly string[]): Promise<FlushResult> {
    if (!listing) {
      // A device that was away too long, or is new, must start from storage before it writes.
      const forgetting = await this.#forgetting();
      if (forgetting) {
        const now = await this.#now();
        // Before changes that were held back get a new time, it must know what others wrote until then.
        if ((await this.#standing(forgetting, now)) !== "member" || (await this.#heldBack(forgetting, now))) listing = (await this.#pull()).keys;
      } else if (this.#settingsMissing || this.#settingsError) {
        // The pull waits for the settings if it must.
        listing = (await this.#pull()).keys;
      }
    }
    const { newSiteId, lost } = await this.#detectRestore(listing);
    await this.#raiseHeldBack();
    const { cells, oversized, more } = await this.#pendingCells();
    if (this.#settingsError && cells.length > 0) throw this.#settingsError;
    let segment: string | undefined;
    if (cells.length > 0) segment = await this.#writeSegment(cells);
    const checkpoint = await this.#maybeCheckpoint(lost.length > 0);
    if (lost.length > 0 && !checkpoint) await this.#requeueOwn(lost);
    const snapshot = await this.#maybeSnapshot();
    const deleted = await this.#compact();
    // A row too large to send must not make a device that syncs all the time start again.
    const forgotten = more ? 0 : await this.#completed();
    return {
      cells: cells.length,
      ...(oversized > 0 ? { oversized } : {}),
      ...(segment ? { segment } : {}),
      ...(newSiteId ? { newSiteId } : {}),
      ...(checkpoint ? { checkpoint } : {}),
      ...(snapshot ? { snapshot } : {}),
      ...(deleted > 0 ? { deleted } : {}),
      ...(forgotten > 0 ? { forgotten } : {}),
    };
  }

  /**
   * After a flush that sent everything it can: if the pull before it merged
   * everything, that was a completed sync. Then raise the floor, and forget
   * the deleted rows below it.
   */
  async #completed(): Promise<number> {
    const { db, schema } = this.#options;
    const at = this.#pulledAt;
    if (at === undefined) return 0;
    this.#pulledAt = undefined;
    await this.#noteSync(at);
    const { floor = 0, forgetting } = await this.#life();
    // Not at once: a device may not see yet that it was turned on.
    if (!forgetting || at < forgetting.since + forgetting.delayMs) return 0;
    const next = at - (this.#options.testHooks?.forgetEarly ? 0 : waitMs(forgetting));
    // It costs a look at every deleted row, so not at every sync.
    if (next < floor + forgetting.delayMs / 8) return 0;
    return db.transaction(async () => {
      await db.run("UPDATE deaddrop_life SET floor = ? WHERE id = 1", [BigInt(next)]);
      return forgetRows(db, schema, next);
    });
  }

  /**
   * Changes that could not be sent for long, because their row was too large.
   * Others refuse stamps that old, so raise them, as for a device that joins.
   * A device that sends all it can has none from before then. If the last pull
   * could not read everything, go by the last that did: what this device does not
   * know yet is newer than that, and must win.
   */
  async #raiseHeldBack(): Promise<void> {
    const { db, schema } = this.#options;
    const { forgetting, syncedAt } = await this.#life();
    const upToDateAt = this.#pulledAt ?? syncedAt;
    const raise = forgetting && upToDateAt !== undefined && (await this.#heldBack(forgetting, upToDateAt));
    if (!raise) return;
    await db.transaction(async () => {
      await db.exec(raise);
      // A resolver goes by the times.
      collect(this.#resolverErrors, await projectAgain(db, this.#plan, `SELECT DISTINCT tbl, pk FROM temp.deaddrop_held WHERE tbl IN (${Object.keys(schema).map(quoteText).join(", ")})`));
    });
  }

  /** SQL that raises them, if there are any. */
  async #heldBack({ expireAfterMs, delayMs }: Forgetting, now: number): Promise<string | undefined> {
    const { any, raise } = raiseHeldBackSql(Math.max(0, now - expireAfterMs - delayMs));
    return (await this.#options.db.all(any)).length > 0 ? raise : undefined;
  }

  /** This device was up to date at `at`. Not written at every sync: an earlier time only makes it expire a little sooner. */
  async #noteSync(at: number): Promise<void> {
    const { syncedAt, forgetting } = await this.#life();
    if (syncedAt !== undefined && at < syncedAt + (forgetting ? forgetting.delayMs / 8 : 3_600_000)) return;
    await this.#options.db.run("UPDATE deaddrop_life SET synced_at = ? WHERE id = 1", [BigInt(at)]);
  }

  async #writeSegment(cells: readonly Cell[]): Promise<string> {
    const { db, store, dataset, keyring, random } = this.#options;
    await this.#checkDataset();
    // Reserve the seq before writing: a crash after the put can then never make
    // this site reuse a seq, which is what restore detection relies on.
    const { site, seq } = await db.transaction(async () => {
      await db.run("UPDATE deaddrop_site SET last_seq = last_seq + 1 WHERE id = 1");
      const row = await this.#site();
      return { site: String(row["site_id"]), seq: Number(row["last_seq"]) };
    });
    const encoded = encodeSegment({ dataset, site, seq, cells }, keyring ? { keyring, random } : undefined);
    if (encoded.bytes.length > this.#maxBytes) {
      throw new DeaddropError("DEADDROP_INVARIANT", `Segment of ${encoded.bytes.length} bytes exceeds the limit despite packing`);
    }
    const key = `${this.#root}/sites/${site}/seg/${encoded.name}`;
    await db.run("INSERT OR IGNORE INTO deaddrop_written (key, landed) VALUES (?, 0)", [key]);
    await store.put(key, encoded.bytes);
    await db.transaction(async () => {
      await db.exec(FLUSHED_TABLE_SQL);
      for (let offset = 0; offset < cells.length; offset += 100) {
        const chunk = cells.slice(offset, offset + 100);
        await db.run(
          `INSERT INTO temp.deaddrop_flushed (tbl, pk, col, hlc, site, value) VALUES ${chunk.map(() => "(?, ?, ?, ?, ?, ?)").join(", ")}`,
          chunk.flatMap((cell) => [cell.table, cell.pk, cell.column, cell.hlc, cell.site, cell.value]),
        );
      }
      // A cell edited again since it was read stays pending.
      await db.run(
        `DELETE FROM deaddrop_dirty WHERE (tbl, pk, col) IN (
           SELECT f.tbl, f.pk, f.col FROM temp.deaddrop_flushed f
           JOIN deaddrop_cells c ON c.tbl = f.tbl AND c.pk = f.pk AND c.col = f.col AND c.hlc = f.hlc)`,
      );
      // deaddrop_own stays the fold of this site's written segments. A segment
      // that landed without this transaction committing is dominated by the
      // next one, which re-sends every cell still dirty.
      await db.exec(foldSql("deaddrop_own", "temp.deaddrop_flushed"));
      await db.run("UPDATE deaddrop_site SET own_seq = max(own_seq, ?) WHERE id = 1", [seq]);
      await db.run("INSERT OR IGNORE INTO deaddrop_applied (key) VALUES (?)", [key]);
      await db.run("UPDATE deaddrop_written SET landed = 1 WHERE key = ?", [key]);
    });
    return key;
  }

  /**
   * Once `checkpointEvery` recorded segments are not yet covered, write a
   * checkpoint: the fold of every segment this site recorded (`deaddrop_own`),
   * listing the names of those still in storage.
   */
  /** `repair`: write one now, because storage lost files this site wrote. */
  async #maybeCheckpoint(repair: boolean): Promise<string | undefined> {
    const { db, store, dataset, keyring, random, clock } = this.#options;
    const every = this.#options.checkpointEvery ?? DEFAULT_CHECKPOINT_EVERY;
    const [row] = await db.all("SELECT site_id, own_seq, (SELECT count(*) FROM deaddrop_written WHERE ckpt IS NULL AND landed = 1) AS pending FROM deaddrop_site WHERE id = 1");
    const pending = Number(row!["pending"]);
    if (!repair && (pending === 0 || pending < every)) return undefined;
    const site = String(row!["site_id"]);
    const seq = Number(row!["own_seq"]);
    await this.#checkDataset();
    const segPrefix = `${this.#root}/sites/${site}/seg/`;
    // Covers names only recorded segments. One whose put failed may or may not
    // exist; its cells stayed pending, so the checkpoint need not hold them.
    const written = (await db.all("SELECT key FROM deaddrop_written WHERE landed = 1 ORDER BY key")).map((r) => String(r["key"]));
    const covers = written.filter((key) => key.startsWith(segPrefix)).map((key) => key.slice(segPrefix.length));
    const { forgetting } = await this.#life();
    if (forgetting) {
      const visible = await this.#visibleFloor(forgetting);
      if (visible !== undefined) await db.exec(dropOwnSql(visible));
    }
    const cells = (await db.all("SELECT tbl, pk, col, hlc, site, value FROM deaddrop_own ORDER BY tbl, pk, col")).map(toCell);
    const encoded = encodeSegment({ dataset, site, seq, cells, covers }, keyring ? { keyring, random } : undefined, "ckpt");
    // Too large for readers: skip it. Segments stay uncompacted, which is safe.
    if (encoded.bytes.length > this.#maxBytes) return undefined;
    const key = `${this.#root}/sites/${site}/ckpt/${encoded.name}`;
    await store.put(key, encoded.bytes);
    await db.transaction(async () => {
      await db.run("INSERT OR REPLACE INTO deaddrop_ckpts (seq, key, at) VALUES (?, ?, ?)", [seq, key, clock ? clock.now() : null]);
      await db.run("INSERT OR IGNORE INTO deaddrop_applied (key) VALUES (?)", [key]);
      for (const name of covers) {
        await db.run("UPDATE deaddrop_written SET ckpt = ? WHERE key = ? AND ckpt IS NULL", [seq, segPrefix + name]);
      }
      // Readers may have merged a segment whose put failed. Its cells stayed
      // pending, so once nothing is, they are all in this checkpoint.
      await db.run("UPDATE deaddrop_written SET ckpt = ? WHERE landed = 0 AND ckpt IS NULL AND NOT EXISTS (SELECT 1 FROM deaddrop_dirty)", [seq]);
    });
    return key;
  }

  /**
   * Once `snapshotEvery` files have been applied since the last snapshot,
   * and nothing local is pending, write every winning cell, and every parked
   * one, with the exact set of files those cells are the fold of.
   */
  async #maybeSnapshot(): Promise<string | undefined> {
    const { db, store, dataset, keyring, random, clock } = this.#options;
    const every = this.#options.snapshotEvery ?? DEFAULT_SNAPSHOT_EVERY;
    const [due] = await db.all(
      `SELECT applied_total - snap_applied AS fresh, (SELECT count(*) FROM deaddrop_dirty) AS dirty FROM deaddrop_site WHERE id = 1`,
    );
    if (Number(due!["dirty"]) > 0 || (Number(due!["fresh"]) < every && !(await this.#mustAnnounceFloor()))) return undefined;
    await this.#checkDataset();
    const sitesPrefix = `${this.#root}/sites/`;
    // One read transaction, so app writes cannot slip in between the cells
    // and the frontier.
    const taken = await db.transaction(async () => {
      if (Number((await db.all("SELECT count(*) AS n FROM deaddrop_dirty"))[0]!["n"]) > 0) return undefined;
      const site = await this.#site();
      const cells = (await db.all(`SELECT tbl, pk, col, hlc, site, value FROM deaddrop_cells
        UNION SELECT tbl, pk, col, hlc, site, value FROM deaddrop_parked ORDER BY tbl, pk, col, site`)).map(toCell);
      const appliedKeys = (await db.all("SELECT key FROM deaddrop_applied ORDER BY key")).map((row) => String(row["key"]));
      const { floor, forgetting } = await this.#life();
      return { site: String(site["site_id"]), cells, appliedKeys, appliedTotal: Number(site["applied_total"]), ...(forgetting && floor ? { floor } : {}) };
    });
    if (!taken) return undefined;
    let sources = taken.appliedKeys;
    if (this.#options.testHooks?.snapshotClaimsListed) sources = [...sources, ...(await store.list(sitesPrefix))];
    const frontier = [...new Set(sources)]
      .filter((key) => { const kind = parseKey(sitesPrefix, key)?.kind; return kind === "seg" || kind === "ckpt"; })
      .map((key) => key.slice(sitesPrefix.length))
      .sort();
    const [row] = await db.all("UPDATE deaddrop_site SET snap_seq = snap_seq + 1 WHERE id = 1 RETURNING snap_seq");
    const seq = Number(row!["snap_seq"]);
    const encoded = encodeSegment({ dataset, site: taken.site, seq, cells: taken.cells, frontier, ...(taken.floor === undefined ? {} : { floor: taken.floor }) }, keyring ? { keyring, random } : undefined, "snap");
    // Snapshots are only an optimisation: skip one readers would refuse.
    if (encoded.bytes.length > this.#maxBytes) return undefined;
    const key = `${sitesPrefix}${taken.site}/snap/${encoded.name}`;
    await store.put(key, encoded.bytes);
    await db.transaction(async () => {
      await db.run("INSERT OR REPLACE INTO deaddrop_snaps (key, seq, at) VALUES (?, ?, ?)", [key, seq, clock ? clock.now() : null]);
      await db.run("UPDATE deaddrop_site SET snap_applied = ? WHERE id = 1", [taken.appliedTotal]);
      if (taken.floor !== undefined) {
        this.#floorLost = false;
        // Storage may break this one too. That shows at the next look, not at every sync.
        await db.run(`UPDATE deaddrop_life SET checked_at = (SELECT ${NOW_MS_SQL} FROM deaddrop_site WHERE id = 1) WHERE id = 1`);
      }
      if (taken.floor !== undefined) await db.run(`INSERT OR REPLACE INTO deaddrop_floors (key, floor, at) SELECT ?, ?, ${NOW_MS_SQL} FROM deaddrop_site WHERE id = 1`, [key, BigInt(taken.floor)]);
    });
    return key;
  }

  /** The highest floor of a snapshot this site wrote that every device can see, if there is anything to leave out for it. */
  async #visibleFloor({ delayMs }: Forgetting): Promise<number | undefined> {
    const { db } = this.#options;
    if (this.#options.testHooks?.skipFloor) return (await this.#life()).floor;
    for (const row of await db.all("SELECT key, floor FROM deaddrop_floors WHERE at <= ? ORDER BY floor DESC", [BigInt((await this.#now()) - delayMs)])) {
      const floor = Number(row["floor"]);
      if ((await db.all(`SELECT 1 FROM deaddrop_own o WHERE ${forgottenOwn(floor)} LIMIT 1`)).length === 0) return undefined;
      if (await this.#readsBack(String(row["key"]))) return floor;
      // It never landed whole, or is gone. The next snapshot announces the floor again.
      await db.run("DELETE FROM deaddrop_floors WHERE key = ?", [row["key"]!]);
    }
    return undefined;
  }

  /**
   * After a pull: did storage lose the snapshot with the highest floor, or was
   * it damaged? Sites no longer publish the deletions it accounts for, so any
   * device must replace it. Reading one can be much work, so that is done twice
   * per `delayMs`: a new device waits two of them for the replacement.
   */
  async #noteFloorLoss(keys: readonly string[], { delayMs }: Forgetting): Promise<void> {
    const { db, store } = this.#options;
    this.#floorLost = false;
    const { announced, floor = 0, checkedAt } = await this.#life();
    const parse = (key: string) => parseKey(`${this.#root}/sites/`, key);
    const known = announced === undefined ? undefined : parse(announced);
    const listed = keys.map(parse).filter((parsed) => parsed?.floor !== undefined) as ParsedKey[];
    const highest = Math.max(known?.floor ?? 0, ...listed.map((parsed) => parsed.floor!));
    const equals = listed.filter((parsed) => parsed.floor === highest);
    const [best] = equals;
    if (!best) {
      if (known) this.#floorLost = (await store.get(known.key)) === undefined;
      return;
    }
    if (best.floor !== known?.floor) await db.run("UPDATE deaddrop_life SET announced = ? WHERE id = 1", [best.key]);
    const now = await this.#now();
    if (checkedAt !== undefined && now - checkedAt < delayMs / 2) return;
    this.#floorLost = true;
    for (const { key } of equals) {
      if (await this.#isDamaged(key)) continue;
      this.#floorLost = false;
      break;
    }
    // Until it is replaced, look again at the next sync, but only if this device can replace it.
    if (!this.#floorLost || floor < highest) await db.run("UPDATE deaddrop_life SET checked_at = ? WHERE id = 1", [BigInt(now)]);
  }

  /** Is this file gone, incomplete or forged? Not merely one this device has no key for, or is too old to read. */
  async #isDamaged(key: string): Promise<boolean> {
    const { store, dataset, keyring } = this.#options;
    const { site, name } = parseKey(`${this.#root}/sites/`, key)!;
    const bytes = await store.get(key);
    if (!bytes) return true;
    try {
      decodeSegment(bytes, { dataset, site, name }, keyring);
      return false;
    } catch (error) {
      if (!(error instanceof DeaddropError)) throw error;
      return error.code === "DEADDROP_FORMAT" || FORGED_CODES.has(error.code);
    }
  }

  /** Does this site still publish forgotten cells that no snapshot of its own accounts for, or did storage lose the one that did? */
  async #mustAnnounceFloor(): Promise<boolean> {
    const { floor, announced } = await this.#life();
    if (!floor || this.#options.testHooks?.skipFloor) return false;
    if (this.#floorLost && floor >= (parseKey(`${this.#root}/sites/`, announced!)?.floor ?? 0)) return true;
    const [own] = await this.#options.db.all("SELECT coalesce(max(floor), 0) AS floor FROM deaddrop_floors");
    return (await this.#options.db.all(`SELECT 1 FROM deaddrop_own o WHERE o.hlc >= ${stampAt(Number(own!["floor"]))} AND ${forgottenOwn(floor)} LIMIT 1`)).length > 0;
  }

  /**
   * Delete the segments this database wrote that its newest checkpoint older
   * than the grace period covers, and its own older checkpoints. That
   * checkpoint is read back and verified first, so a write that never fully
   * landed covers nothing. Files other writers made are never touched.
   */
  async #compact(): Promise<number> {
    const { clock } = this.#options;
    if (!clock) return 0;
    // A device that sees neither the old files nor the new one would take its sync for complete.
    const { forgetting } = await this.#life();
    const cutoff = clock.now() - Math.max(this.#options.compactAfterMs ?? DEFAULT_COMPACT_AFTER_MS, forgetting?.delayMs ?? 0);
    return (await this.#compactCheckpoints(cutoff)) + (await this.#compactSnapshots(cutoff));
  }

  /** Delete this site's older snapshots once its newest snapshot past the grace period reads back intact. */
  async #compactSnapshots(cutoff: number): Promise<number> {
    const { db, store } = this.#options;
    const [newest] = await db.all("SELECT key, seq FROM deaddrop_snaps WHERE at IS NOT NULL AND at <= ? ORDER BY seq DESC LIMIT 1", [cutoff]);
    if (!newest) return 0;
    const older = (await db.all("SELECT key FROM deaddrop_snaps WHERE seq < ?", [newest["seq"] ?? 0])).map((r) => String(r["key"]));
    if (older.length === 0 || !(await this.#readsBack(String(newest["key"])))) return 0;
    await forEachLimit(older, DELETE_CONCURRENCY, async (key) => {
      await store.delete(key);
      await db.run("DELETE FROM deaddrop_snaps WHERE key = ?", [key]);
    });
    return older.length;
  }

  /** Is this site's own file in storage, complete and readable? */
  async #readsBack(key: string): Promise<boolean> {
    const { store, dataset, keyring } = this.#options;
    const parsed = parseKey(`${this.#root}/sites/`, key);
    if (!parsed) return false;
    try {
      const bytes = await store.get(key);
      if (!bytes) return false;
      decodeSegment(bytes, { dataset, site: parsed.site, name: parsed.name }, keyring);
      return true;
    } catch (error) {
      if (error instanceof DeaddropError) return false;
      throw error;
    }
  }

  async #compactCheckpoints(cutoff: number): Promise<number> {
    const { db, store } = this.#options;
    const [newest] = await db.all("SELECT seq, key FROM deaddrop_ckpts WHERE at IS NOT NULL AND at <= ? ORDER BY seq DESC LIMIT 1", [cutoff]);
    if (!newest) return 0;
    const upto = Number(newest["seq"]);
    const uncovered = this.#options.testHooks?.compactUncovered ? " OR ckpt IS NULL" : "";
    const segments = (await db.all(`SELECT key FROM deaddrop_written WHERE ckpt <= ?${uncovered}`, [upto])).map((r) => String(r["key"]));
    const checkpoints = (await db.all("SELECT key FROM deaddrop_ckpts WHERE seq < ?", [upto])).map((r) => String(r["key"]));
    if (segments.length === 0 && checkpoints.length === 0) return 0;
    if (!(await this.#readsBack(String(newest["key"])))) return 0;
    await forEachLimit(segments, DELETE_CONCURRENCY, async (key) => {
      await store.delete(key);
      await db.run("DELETE FROM deaddrop_written WHERE key = ?", [key]);
    });
    await forEachLimit(checkpoints, DELETE_CONCURRENCY, async (key) => {
      await store.delete(key);
      await db.run("DELETE FROM deaddrop_ckpts WHERE key = ?", [key]);
    });
    return segments.length + checkpoints.length;
  }

  /**
   * Restore detection, and whether storage lost files this site wrote:
   * `lost` means the next checkpoint must be written now, since it holds
   * the fold of everything this site ever wrote.
   */
  async #detectRestore(listing?: readonly string[]): Promise<{ newSiteId?: string; lost: readonly string[] }> {
    const prefix = `${this.#root}/sites/${await this.siteId()}/`;
    const keys = listing ? listing.filter((key) => key.startsWith(prefix)) : await this.#options.store.list(prefix);
    const newSiteId = await this.#rotateIfCopied(keys);
    return newSiteId ? { newSiteId, lost: [] } : { lost: await this.#ownFilesLost(prefix, keys) };
  }

  /**
   * If storage holds a segment or checkpoint from this site with a higher
   * seq than this database ever reserved, this database is a restored backup
   * or a clone. Writing on as the same site would reuse seqs and stamps, so
   * take a new site id, and start a fresh own-log. Everything local is kept,
   * and every file that storage still holds is read again.
   */
  async #rotateIfCopied(keys: readonly string[]): Promise<string | undefined> {
    const { db, store, random } = this.#options;
    const site = await this.#site();
    const siteId = String(site["site_id"]);
    let highest = 0;
    for (const key of keys) {
      const parsed = parseKey(`${this.#root}/sites/`, key);
      // Snapshots number themselves separately, so they say nothing about last_seq.
      if (parsed && parsed.site === siteId && parsed.kind !== "snap" && parsed.seq > highest) highest = parsed.seq;
    }
    if (highest <= Number(site["last_seq"])) return undefined;
    const fresh = newId(random);
    const again = new Set(keys);
    // A listing can miss files. Those that are gone stay on record, to be reported as vanished.
    const unlisted = (await db.all("SELECT key FROM deaddrop_applied")).map((row) => String(row["key"])).filter((key) => !again.has(key));
    await forEachLimit(unlisted, FETCH_CONCURRENCY, async (key) => {
      if ((await store.get(key)) !== undefined) again.add(key);
    });
    await db.transaction(async () => {
      await db.run("UPDATE deaddrop_site SET site_id = ?, last_seq = 0, own_seq = 0 WHERE id = 1 AND site_id = ?", [fresh, siteId]);
      await this.#adoptPending(siteId, fresh);
      await db.run("DELETE FROM deaddrop_own");
      await db.run("DELETE FROM deaddrop_ckpts");
      await db.run("DELETE FROM deaddrop_written");
      await db.run("DELETE FROM deaddrop_snaps");
      await db.run("DELETE FROM deaddrop_floors");
      await db.run("DELETE FROM deaddrop_republished");
      // This copy may have merged files it never recorded writing, which
      // moving values to the new id undid. And a value of any site from the
      // same time as one of those may win from the new id, though not from the old.
      for (const key of again) await db.run("DELETE FROM deaddrop_applied WHERE key = ?", [key]);
    });
    return fresh;
  }

  /**
   * A copy took a new site id. Counters and version tracking name the site
   * that wrote a value, and the original kept writing under the old id, so
   * move what this copy has not published yet to the new one. What was pending
   * when the backup was made may also have been published by the original: a
   * counter then counts it twice, which nothing here can tell apart. A value
   * keeps the time it was written, so it does not beat text written since.
   */
  async #adoptPending(old: string, fresh: string): Promise<void> {
    const { db, schema } = this.#options;
    const pending = (column: string) => `EXISTS (SELECT 1 FROM deaddrop_dirty d WHERE d.tbl = deaddrop_cells.tbl AND d.pk = deaddrop_cells.pk AND d.col = ${column})`;
    const statements: string[] = [];
    for (const [table, spec] of Object.entries(schema)) {
      for (const [column, policy] of Object.entries(spec.columns)) {
        const from = `deaddrop_cells.tbl = ${quoteText(table)} AND deaddrop_cells.site = '${old}'`;
        if (policy.kind === "counter") {
          const before = quoteText(`${column}+${old}`);
          const after = quoteText(`${column}+${fresh}`);
          const own = "o.tbl = deaddrop_cells.tbl AND o.pk = deaddrop_cells.pk AND o.col = deaddrop_cells.col";
          const mine = `${from} AND deaddrop_cells.col = ${before} AND ${pending(before)}`;
          statements.push(
            // The part not published yet, then the published part as it was.
            `INSERT INTO deaddrop_cells (tbl, pk, col, hlc, site, value)
              SELECT tbl, pk, ${after}, (SELECT hlc FROM deaddrop_site WHERE id = 1), '${fresh}', value - coalesce((SELECT o.value FROM deaddrop_own o WHERE ${own}), 0) FROM deaddrop_cells WHERE ${mine};`,
            `INSERT INTO deaddrop_dirty (tbl, pk, col) SELECT tbl, pk, ${after} FROM deaddrop_cells WHERE ${mine};`,
            `UPDATE deaddrop_cells SET (hlc, value) = (SELECT o.hlc, o.value FROM deaddrop_own o WHERE ${own}) WHERE ${mine} AND EXISTS (SELECT 1 FROM deaddrop_own o WHERE ${own});`,
            `DELETE FROM deaddrop_cells WHERE ${mine} AND NOT EXISTS (SELECT 1 FROM deaddrop_own o WHERE ${own});`,
            `DELETE FROM deaddrop_dirty WHERE tbl = ${quoteText(table)} AND col = ${before};`,
          );
        } else if (tracksVersions(policy)) {
          const replaced = `FROM deaddrop_cells JOIN deaddrop_own w ON w.tbl = deaddrop_cells.tbl AND w.pk = deaddrop_cells.pk AND w.col = deaddrop_cells.col AND w.site = '${old}' AND w.hlc < deaddrop_cells.hlc
            JOIN deaddrop_own r ON ${runOf("r", "w", column)}
            JOIN deaddrop_cells n ON n.tbl = w.tbl AND n.pk = w.pk AND n.col = r.col AND n.value = r.value
            WHERE ${from} AND deaddrop_cells.col = ${quoteText(column)} AND ${pending(quoteText(column))}`;
          const name = versionColumn(column, "r.value", "w.site");
          statements.push(
            // A value that continues the run published last replaced it knowingly. When
            // a new run was started, the triggers already recorded what became of the old one.
            `INSERT OR IGNORE INTO deaddrop_dirty (tbl, pk, col) SELECT w.tbl, w.pk, ${name} ${replaced};`,
            `INSERT INTO deaddrop_cells (tbl, pk, col, hlc, site, value) SELECT w.tbl, w.pk, ${name}, ${tickAfter("w.hlc")}, w.site, NULL ${replaced}
              ON CONFLICT (tbl, pk, col) DO UPDATE SET hlc = excluded.hlc, value = NULL WHERE excluded.hlc > deaddrop_cells.hlc;`,
            `UPDATE deaddrop_cells SET value = CASE WHEN col = ${quoteText(column)} THEN value ELSE hlc END, site = '${fresh}'
              WHERE ${from} AND deaddrop_cells.col IN (${quoteText(column)}, ${quoteText(runColumn(column))}) AND ${pending(quoteText(column))};`,
          );
        }
      }
    }
    if (statements.length > 0) await db.exec([STAMP_SQL, ...statements].join("\n"));
  }

  /**
   * Whether a file this site wrote is gone: its newest checkpoint, or a
   * segment after it, whether recorded at write time or seen in a pull (a
   * put can land and still fail). Older files are covered by that
   * checkpoint. A listing can miss files, so absence is confirmed with a read.
   */
  async #ownFilesLost(prefix: string, listed: readonly string[]): Promise<string[]> {
    if (this.#options.testHooks?.skipRepair) return [];
    const { db, store } = this.#options;
    const present = new Set(listed);
    const handled = new Set((await db.all("SELECT key FROM deaddrop_republished")).map((row) => String(row["key"])));
    const lost: string[] = [];
    const check = async (key: string) => {
      if (!handled.has(key) && !present.has(key) && (await store.get(key)) === undefined) lost.push(key);
    };
    const [newest] = await db.all("SELECT seq, key FROM deaddrop_ckpts ORDER BY seq DESC LIMIT 1");
    if (newest) await check(String(newest["key"]));
    const after = newest ? Number(newest["seq"]) : 0;
    const own = await db.all(
      "SELECT key FROM deaddrop_written WHERE landed = 1 UNION SELECT key FROM deaddrop_applied WHERE key > ? AND key < ?",
      [`${prefix}seg/`, `${prefix}seg0`],
    );
    for (const row of own) {
      const key = String(row["key"]);
      const parsed = parseKey(`${this.#root}/sites/`, key);
      if (parsed && parsed.seq > after) await check(key);
    }
    return lost;
  }

  /**
   * Repair when a checkpoint of everything this site wrote would be too
   * large: queue every own cell that still wins to be written again, with its
   * original stamp, in ordinary segments. Readers keep counting the lost
   * files as vanished, since no checkpoint explains them, but lose no cells.
   */
  async #requeueOwn(lost: readonly string[]): Promise<void> {
    const { db } = this.#options;
    await db.transaction(async () => {
      await db.run(
        `INSERT OR IGNORE INTO deaddrop_dirty (tbl, pk, col)
         SELECT o.tbl, o.pk, o.col FROM deaddrop_own o
         JOIN deaddrop_cells c ON c.tbl = o.tbl AND c.pk = o.pk AND c.col = o.col
         WHERE c.hlc = o.hlc AND c.site = o.site`,
      );
      for (const key of lost) await db.run("INSERT OR IGNORE INTO deaddrop_republished (key) VALUES (?)", [key]);
    });
  }

  /**
   * The pending cells for the next segment: whole rows, in order, while they
   * fit the cell limit and an estimated byte budget. A row too large for any
   * segment is skipped and counted, and stays pending.
   */
  async #pendingCells(): Promise<{ cells: Cell[]; oversized: number; more: boolean }> {
    const { db } = this.#options;
    const cellLimit = this.#options.maxCellsPerSegment ?? DEFAULT_MAX_CELLS;
    // Leave room for the header, the trailing hash, and in sealed files the
    // envelope, the Poly1305 tag and up to 12.5% PADMÉ padding.
    const byteBudget = Math.floor(this.#maxBytes / 1.13) - 1024;
    // Read the backlog in pages with a keyset cursor, so draining a large
    // backlog reads each pending cell about once. A page always holds whole
    // rows: SQLite tables have at most 2000 columns.
    const pageSize = Math.max(cellLimit, 2048) + 1;
    const cells: Cell[] = [];
    let bytes = 0;
    let oversized = 0;
    let cursor: Cell | undefined;
    for (;;) {
      const page = (await db.all(
        `SELECT d.tbl, d.pk, d.col, c.hlc, c.site, c.value
         FROM deaddrop_dirty d JOIN deaddrop_cells c ON c.tbl = d.tbl AND c.pk = d.pk AND c.col = d.col
         ${cursor ? "WHERE (d.tbl, d.pk, d.col) > (?, ?, ?)" : ""}
         ORDER BY d.tbl, d.pk, d.col LIMIT ?`,
        cursor ? [cursor.table, cursor.pk, cursor.column, pageSize] : [pageSize],
      )).map(toCell);
      const full = page.length === pageSize;
      const rows = groupRows(page);
      // The last row of a full page may continue on the next page.
      if (full) rows.pop();
      for (const row of rows) {
        const rowBytes = encodeCbor(row.map((cell) => [cell.table, cell.pk, cell.column, cell.hlc, cell.site, cell.value])).length;
        if (rowBytes > byteBudget) {
          oversized += 1;
          continue;
        }
        if (cells.length > 0 && (cells.length + row.length > cellLimit || bytes + rowBytes > byteBudget)) return { cells, oversized, more: true };
        cells.push(...row);
        bytes += rowBytes;
      }
      if (!full) return { cells, oversized, more: false };
      cursor = rows.at(-1)?.at(-1);
      if (!cursor) throw new DeaddropError("DEADDROP_INVARIANT", "A row has more cells than a page holds");
    }
  }



  /**
   * Before the first write: make sure this device's encryption setting
   * matches the dataset's, and that its current key is the one storage knows
   * under that id. Creates `dataset.cbor` if no device has yet. A partial or
   * unreadable file refuses the write (`DEADDROP_FORMAT`); retry later.
   */
  async #checkDataset(): Promise<void> {
    const { store, dataset, keyring } = this.#options;
    const current = keyring?.current;
    if (this.#checkedFor === (current ?? "")) return;
    const marker = await store.get(datasetMarkerKey(dataset));
    if (!marker) {
      // Deterministic contents: concurrent first writers with the same setting write identical bytes.
      const { forgetting } = await this.#life();
      await store.put(datasetMarkerKey(dataset), datasetMarkerBytes(dataset, { encrypted: keyring !== undefined, ...(forgetting ? { forgetting } : {}) }));
    } else if (parseDatasetMarker(marker, dataset).encrypted !== (keyring !== undefined)) {
      throw new DeaddropError("DEADDROP_ENCRYPTION_MISMATCH", keyring
        ? "This dataset is not encrypted, but a keyring was given"
        : "This dataset is encrypted; open it with a keyring");
    }
    if (keyring && (await checkKeyring(store, dataset, keyring, [keyring.current])).length > 0) {
      throw new DeaddropError("DEADDROP_KEY_MISMATCH", `Key ${keyring.current} is not the key this dataset uses under that id`);
    }
    this.#checkedFor = current ?? "";
  }

  async #site(): Promise<SqlRow> {
    const [row] = await this.#options.db.all("SELECT site_id, last_seq, hlc, applied_total FROM deaddrop_site WHERE id = 1");
    if (!row) throw new DeaddropError("DEADDROP_INVARIANT", "deaddrop is not installed in this database");
    return row;
  }

}

function toCell(row: SqlRow): Cell {
  return {
    table: String(row["tbl"]),
    pk: row["pk"] ?? null,
    column: String(row["col"]),
    hlc: row["hlc"] as bigint,
    site: String(row["site"]),
    value: row["value"] ?? null,
  };
}

/** Reject cells the merge must never see; the whole segment is then treated as unreadable. */
function validateCells(cells: readonly Cell[]): void {
  for (const cell of cells) {
    if (cell.column === EXISTS_COLUMN && cell.value !== 0n && cell.value !== 1n) {
      throw new DeaddropError("DEADDROP_FORMAT", "Row-existence cell must be 0 or 1");
    }
    // It becomes part of a column name.
    if (cell.column.endsWith("^") && typeof cell.value !== "bigint") throw new DeaddropError("DEADDROP_FORMAT", "A run must be an integer");
    if (cell.pk === null || !/^[0-9a-f]{32}$/.test(cell.site) || cell.table.length === 0 || cell.column.length === 0) {
      throw new DeaddropError("DEADDROP_FORMAT", "Segment cell is invalid");
    }
  }
}

/**
 * Run `fetch` on up to `limit` items ahead, and `consume` each result one at
 * a time in input order. A failure stops new work and is rethrown once the
 * requests already started have settled.
 */
async function inOrder<T, R>(items: readonly T[], limit: number, fetch: (item: T) => Promise<R>, consume: (item: T, result: R) => Promise<void>): Promise<void> {
  const pending: Promise<R>[] = [];
  let next = 0;
  const fill = () => {
    while (next < items.length && pending.length < limit) {
      const started = fetch(items[next++]!);
      // Awaited below, in order. Until then a failure would count as unhandled, which ends a Node process.
      started.catch(() => {});
      pending.push(started);
    }
  };
  try {
    fill();
    for (let index = 0; index < items.length; index += 1) {
      const result = await pending.shift()!;
      await consume(items[index]!, result);
      fill();
    }
  } finally {
    await Promise.allSettled(pending);
  }
}

/** Runs one task at a time, in order. A failure does not stop the next. */
function taskQueue(): <T>(task: () => Promise<T>) => Promise<T> {
  let last: Promise<unknown> = Promise.resolve();
  return (task) => {
    const done = last.then(task);
    last = done.catch(() => undefined);
    return done;
  };
}

/** `db`, whose transactions wait for each other: drivers refuse to start one inside another. */
function queueTransactions(db: SqlDriver): SqlDriver {
  const queue = taskQueue();
  return {
    exec: (sql) => db.exec(sql),
    all: (sql, params) => db.all(sql, params),
    run: (sql, params) => db.run(sql, params),
    transaction: (fn) => queue(() => db.transaction(fn)),
  };
}

/** Split cells ordered by (table, pk, column) into rows. */
function groupRows(cells: readonly Cell[]): Cell[][] {
  const rows: Cell[][] = [];
  let identity: string | undefined;
  for (const cell of cells) {
    const next = `${cell.table}\u0000${rowIdentity(cell.pk)}`;
    if (next !== identity) rows.push([]);
    identity = next;
    rows.at(-1)!.push(cell);
  }
  return rows;
}

function rowIdentity(pk: SqlValue): string {
  if (pk instanceof Uint8Array) return `b:${toHex(pk)}`;
  return `${typeof pk}:${String(pk)}`;
}
