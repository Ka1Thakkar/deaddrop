/**
 * The sync engine. It keeps no state in memory between calls: everything
 * lives in the app's SQLite database or in storage. A crash or a thrown fault
 * at any await is therefore equivalent to stopping the process at that point,
 * which is exactly what the simulator exercises.
 *
 * Storage layout (milestone 1):
 *
 * ```text
 * byob/v1/<dataset>/dataset.cbor
 * byob/v1/<dataset>/sites/<siteId>/seg/<seq:012>-<hash16>.seg
 * ```
 *
 * Each site writes only under its own `sites/<siteId>/`, and never rewrites a
 * file, so no storage-level locking or compare-and-swap is ever needed.
 */

import { validateKeyring, type Keyring } from "./crypto.ts";
import { checkKeyring, datasetMarkerBytes, datasetMarkerKey, datasetRoot, parseDatasetMarker } from "./keys.ts";
import { ByobError, type ByobErrorCode } from "./errors.ts";
import type { BlobStore, Random, SqlDriver, SqlRow, SqlValue } from "./ports.ts";
import {
  BYOB_TABLES_SQL,
  EXISTS_COLUMN,
  INCOMING_TABLE_SQL,
  backfillSql,
  mergeSql,
  triggersSql,
  validateSchema,
  type Schema,
  type TestHooks,
} from "./schema.ts";
import { decodeSegment, encodeSegment, parseSegmentName, toHex, type Cell, type Segment } from "./segment.ts";

export interface SyncOptions {
  readonly db: SqlDriver;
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
  /** Simulator-only bug injection. */
  readonly testHooks?: TestHooks;
}

export interface PullResult {
  /** Segments merged into the local database. */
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
}

const REJECTED_CODES: ReadonlySet<ByobErrorCode> = new Set(["BYOB_PLAINTEXT", "BYOB_KEY_REQUIRED", "BYOB_KEY_UNKNOWN", "BYOB_DECRYPT"]);

export interface FlushResult {
  readonly cells: number;
  readonly segment?: string;
  /** Set when this database was found to be a restored or cloned copy and took a new site id. */
  readonly newSiteId?: string;
}

const DATASET_ID = /^[A-Za-z0-9_-]{1,64}$/;
const DEFAULT_MAX_CELLS = 50_000;

export function newId(random: Random): string {
  return toHex(random.bytes(16));
}

/** Register the schema, install byob tables and triggers, and return the engine. */
export async function openSync(options: SyncOptions): Promise<SyncEngine> {
  validateSchema(options.schema);
  if (options.keyring) validateKeyring(options.keyring);
  if (!DATASET_ID.test(options.dataset)) throw new ByobError("BYOB_DATASET", "Dataset id is invalid");
  const { db, schema } = options;
  await db.transaction(async () => {
    await db.exec(BYOB_TABLES_SQL);
    const [site] = await db.all("SELECT dataset FROM byob_site WHERE id = 1");
    if (site && site["dataset"] !== options.dataset) {
      throw new ByobError("BYOB_DATASET", "This database already syncs a different dataset");
    }
    if (!site) {
      await db.run("INSERT INTO byob_site (id, dataset, site_id) VALUES (1, ?, ?)", [options.dataset, newId(options.random)]);
    }
    for (const [table, spec] of Object.entries(schema)) {
      await assertTableShape(db, table, spec.pk, Object.keys(spec.columns));
      await db.exec(triggersSql(table, spec));
      await db.exec(backfillSql(table, spec));
    }
  });
  return new SyncEngine(options);
}

async function assertTableShape(db: SqlDriver, table: string, pk: string, columns: readonly string[]): Promise<void> {
  const info = await db.all(`SELECT name, type, pk, "notnull" AS not_null, dflt_value FROM pragma_table_info(?)`, [table]);
  if (info.length === 0) throw new ByobError("BYOB_SCHEMA", `Table ${table} does not exist`);
  const keyColumns = info.filter((row) => row["pk"] !== 0n);
  const keyType = String(keyColumns[0]?.["type"] ?? "").toUpperCase();
  if (keyColumns.length !== 1 || keyColumns[0]!["name"] !== pk || (keyType !== "TEXT" && keyType !== "BLOB")) {
    throw new ByobError("BYOB_SCHEMA", `Table ${table} needs a single TEXT or BLOB primary key named ${pk}`);
  }
  const names = new Set(info.map((row) => row["name"]));
  for (const column of columns) {
    if (!names.has(column)) throw new ByobError("BYOB_SCHEMA", `Table ${table} has no column ${column}`);
  }
  for (const row of info) {
    const name = String(row["name"]);
    if (name !== pk && !columns.includes(name) && row["not_null"] !== 0n && row["dflt_value"] === null) {
      throw new ByobError("BYOB_SCHEMA", `Unsynced column ${table}.${name} must be nullable or have a default`);
    }
  }
}

export class SyncEngine {
  readonly #options: SyncOptions;
  readonly #root: string;
  readonly #mergeSql: string;
  /** The current key id (or "" for plaintext) whose dataset check passed. */
  #checkedFor: string | undefined;

  constructor(options: SyncOptions) {
    this.#options = options;
    this.#root = datasetRoot(options.dataset);
    this.#mergeSql = mergeSql(options.schema, options.testHooks);
  }

  async siteId(): Promise<string> {
    return String((await this.#site())["site_id"]);
  }

  /** Pull, then flush. */
  async sync(): Promise<{ readonly pull: PullResult; readonly flush: FlushResult }> {
    const pull = await this.pull();
    const flush = await this.flush();
    return { pull, flush };
  }

  /** Read every segment this database has not merged yet. */
  async pull(): Promise<PullResult> {
    const { db, store, dataset } = this.#options;
    const sitesPrefix = `${this.#root}/sites/`;
    const keys = await store.list(sitesPrefix);
    const appliedRows = await db.all("SELECT key FROM byob_applied");
    const applied = new Set(appliedRows.map((row) => String(row["key"])));
    const candidates = keys
      .map((key) => parseKey(sitesPrefix, key))
      .filter((candidate) => candidate !== undefined && !applied.has(candidate.key))
      .sort((a, b) => (a!.site < b!.site ? -1 : a!.site > b!.site ? 1 : a!.seq - b!.seq)) as ParsedKey[];
    let appliedCount = 0;
    let unreadable = 0;
    let tooNew = 0;
    let rejected = 0;
    for (const candidate of candidates) {
      const bytes = await store.get(candidate.key);
      let segment: Segment;
      try {
        if (!bytes) throw new ByobError("BYOB_FORMAT", "Segment is not visible yet");
        const expected = { dataset, site: candidate.site, name: candidate.name };
        try {
          segment = decodeSegment(bytes, expected, this.#options.keyring);
        } catch (error) {
          if (!(this.#options.testHooks?.acceptPlaintext && error instanceof ByobError && error.code === "BYOB_PLAINTEXT")) throw error;
          segment = decodeSegment(bytes, expected);
        }
        validateCells(segment.cells);
      } catch (error) {
        if (!(error instanceof ByobError)) throw error;
        if (error.code === "BYOB_FORMAT_TOO_NEW") {
          tooNew += 1;
        } else if (REJECTED_CODES.has(error.code)) {
          rejected += 1;
        } else {
          unreadable += 1;
          if (this.#options.testHooks?.markUnreadableApplied) {
            await db.run("INSERT OR IGNORE INTO byob_applied (key) VALUES (?)", [candidate.key]);
          }
        }
        continue;
      }
      await this.#apply(segment, candidate.key);
      appliedCount += 1;
    }
    return { applied: appliedCount, unreadable, tooNew, rejected };
  }

  async #apply(segment: Segment, key: string): Promise<void> {
    const { db } = this.#options;
    await db.transaction(async () => {
      const dirtyBefore = await this.#dirtyCount();
      await db.run("UPDATE byob_site SET capture = 0 WHERE id = 1");
      await db.exec(INCOMING_TABLE_SQL);
      for (let offset = 0; offset < segment.cells.length; offset += 100) {
        const chunk = segment.cells.slice(offset, offset + 100);
        await db.run(
          `INSERT INTO temp.byob_incoming (tbl, pk, col, hlc, site, value) VALUES ${chunk.map(() => "(?, ?, ?, ?, ?, ?)").join(", ")}`,
          chunk.flatMap((cell) => [cell.table, cell.pk, cell.column, cell.hlc, cell.site, cell.value]),
        );
      }
      await db.exec(this.#mergeSql);
      await db.run("INSERT OR IGNORE INTO byob_applied (key) VALUES (?)", [key]);
      await db.run("UPDATE byob_site SET capture = 1 WHERE id = 1");
      if ((await this.#dirtyCount()) !== dirtyBefore) {
        throw new ByobError("BYOB_INVARIANT", "Applying incoming changes recorded new local changes");
      }
    });
  }

  /** Write every pending local change as one new immutable segment. */
  async flush(): Promise<FlushResult> {
    const { db, store, dataset } = this.#options;
    const newSiteId = await this.#detectRestore();
    const cells = await this.#pendingCells();
    if (cells.length === 0) return newSiteId ? { cells: 0, newSiteId } : { cells: 0 };
    await this.#checkDataset();
    // Reserve the seq before writing: a crash after the put can then never make
    // this site reuse a seq, which is what restore detection relies on.
    const { site, seq } = await db.transaction(async () => {
      await db.run("UPDATE byob_site SET last_seq = last_seq + 1 WHERE id = 1");
      const row = await this.#site();
      return { site: String(row["site_id"]), seq: Number(row["last_seq"]) };
    });
    const { keyring, random } = this.#options;
    const encoded = encodeSegment({ dataset, site, seq, cells }, keyring ? { keyring, random } : undefined);
    const key = `${this.#root}/sites/${site}/seg/${encoded.name}`;
    await store.put(key, encoded.bytes);
    await db.transaction(async () => {
      for (const cell of cells) {
        // A cell edited again since it was read stays pending.
        await db.run(
          `DELETE FROM byob_dirty WHERE tbl = ? AND pk = ? AND col = ?
             AND (SELECT hlc FROM byob_cells c WHERE c.tbl = ? AND c.pk = ? AND c.col = ?) = ?`,
          [cell.table, cell.pk, cell.column, cell.table, cell.pk, cell.column, cell.hlc],
        );
      }
      await db.run("INSERT OR IGNORE INTO byob_applied (key) VALUES (?)", [key]);
    });
    return { cells: cells.length, segment: key, ...(newSiteId ? { newSiteId } : {}) };
  }

  /**
   * If storage holds a segment from this site with a higher seq than this
   * database ever reserved, this database is a restored backup or a clone.
   * Writing on as the same site would reuse seqs and stamps, so take a new
   * site id. Everything local is kept and the old site's segments are pulled
   * like any other site's.
   */
  async #detectRestore(): Promise<string | undefined> {
    const { db, store, random } = this.#options;
    const site = await this.#site();
    const siteId = String(site["site_id"]);
    const prefix = `${this.#root}/sites/${siteId}/seg/`;
    const keys = await store.list(prefix);
    let highest = 0;
    for (const key of keys) {
      const parsed = parseSegmentName(key.slice(prefix.length));
      if (parsed && parsed.seq > highest) highest = parsed.seq;
    }
    if (highest <= Number(site["last_seq"])) return undefined;
    const fresh = newId(random);
    await db.run("UPDATE byob_site SET site_id = ?, last_seq = 0 WHERE id = 1 AND site_id = ?", [fresh, siteId]);
    return fresh;
  }

  async #pendingCells(): Promise<Cell[]> {
    const { db } = this.#options;
    const limit = this.#options.maxCellsPerSegment ?? DEFAULT_MAX_CELLS;
    const rows = await db.all(
      `SELECT d.tbl, d.pk, d.col, c.hlc, c.site, c.value
       FROM byob_dirty d JOIN byob_cells c ON c.tbl = d.tbl AND c.pk = d.pk AND c.col = d.col
       ORDER BY d.tbl, d.pk, d.col`,
    );
    const cells: Cell[] = [];
    let previousRow: string | undefined;
    for (const row of rows) {
      const rowKey = `${String(row["tbl"])}\u0000${rowIdentity(row["pk"] ?? null)}`;
      if (cells.length >= limit && rowKey !== previousRow) break;
      previousRow = rowKey;
      cells.push({
        table: String(row["tbl"]),
        pk: row["pk"] ?? null,
        column: String(row["col"]),
        hlc: row["hlc"] as bigint,
        site: String(row["site"]),
        value: row["value"] ?? null,
      });
    }
    return cells;
  }

  /**
   * Before the first write: make sure this device's encryption setting
   * matches the dataset's, and that its current key is the one storage knows
   * under that id. Creates `dataset.cbor` if no device has yet. A partial or
   * unreadable file refuses the write (`BYOB_FORMAT`); retry later.
   */
  async #checkDataset(): Promise<void> {
    const { store, dataset, keyring } = this.#options;
    const current = keyring?.current;
    if (this.#checkedFor === (current ?? "")) return;
    const marker = await store.get(datasetMarkerKey(dataset));
    if (!marker) {
      // Deterministic contents: concurrent first writers with the same setting write identical bytes.
      await store.put(datasetMarkerKey(dataset), datasetMarkerBytes(dataset, { encrypted: keyring !== undefined }));
    } else if (parseDatasetMarker(marker, dataset).encrypted !== (keyring !== undefined)) {
      throw new ByobError("BYOB_ENCRYPTION_MISMATCH", keyring
        ? "This dataset is not encrypted, but a keyring was given"
        : "This dataset is encrypted; open it with a keyring");
    }
    if (keyring && (await checkKeyring(store, dataset, keyring, [keyring.current])).length > 0) {
      throw new ByobError("BYOB_KEY_MISMATCH", `Key ${keyring.current} is not the key this dataset uses under that id`);
    }
    this.#checkedFor = current ?? "";
  }

  async #site(): Promise<SqlRow> {
    const [row] = await this.#options.db.all("SELECT site_id, last_seq, hlc FROM byob_site WHERE id = 1");
    if (!row) throw new ByobError("BYOB_INVARIANT", "byob-sync is not installed in this database");
    return row;
  }

  async #dirtyCount(): Promise<bigint> {
    const [row] = await this.#options.db.all("SELECT count(*) AS n FROM byob_dirty");
    return row!["n"] as bigint;
  }
}

interface ParsedKey {
  readonly key: string;
  readonly site: string;
  readonly name: string;
  readonly seq: number;
}

function parseKey(sitesPrefix: string, key: string): ParsedKey | undefined {
  if (!key.startsWith(sitesPrefix)) return undefined;
  const parts = key.slice(sitesPrefix.length).split("/");
  if (parts.length !== 3 || parts[1] !== "seg" || !/^[0-9a-f]{32}$/.test(parts[0]!)) return undefined;
  const parsed = parseSegmentName(parts[2]!);
  if (!parsed) return undefined;
  return { key, site: parts[0]!, name: parts[2]!, seq: parsed.seq };
}

/** Reject cells the merge must never see; the whole segment is then treated as unreadable. */
function validateCells(cells: readonly Cell[]): void {
  for (const cell of cells) {
    if (cell.column === EXISTS_COLUMN && cell.value !== 0n && cell.value !== 1n) {
      throw new ByobError("BYOB_FORMAT", "Row-existence cell must be 0 or 1");
    }
    if (cell.pk === null || !/^[0-9a-f]{32}$/.test(cell.site) || cell.table.length === 0 || cell.column.length === 0) {
      throw new ByobError("BYOB_FORMAT", "Segment cell is invalid");
    }
  }
}

function rowIdentity(pk: SqlValue): string {
  if (pk instanceof Uint8Array) return `b:${toHex(pk)}`;
  return `${typeof pk}:${String(pk)}`;
}
