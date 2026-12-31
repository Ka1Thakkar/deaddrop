/**
 * Deterministic simulation: several devices, each with a real SQLite database
 * and the real sync engine, sharing one faulty `SimStore`. One seed fixes every
 * choice, so any failure replays exactly with `DEADDROP_SEED=<seed>`.
 *
 * After a random run of edits, syncs, crashes, restores, clock jumps and
 * outages, all faults are healed and every device syncs to a fixpoint. Then:
 *
 * 1. Convergence and oracle: every device's app tables equal the projection
 *    of an independent TypeScript fold over every segment in storage, and its
 *    `deaddrop_cells` equal that fold's winners exactly.
 * 2. Durability: every local edit that was not undone by restoring a backup
 *    is in storage, or superseded by a winning stamp.
 * 3. No echo: the engine asserts this itself on every apply.
 * 4. Frontiers only forget what is safe to forget: a device drops an applied
 *    file only when a checkpoint of the same site that it also applied has
 *    an equal or higher seq, or when the file is a snapshot. Restoring a
 *    backup is the exception.
 * 5. Nothing is left pending: `deaddrop_dirty` is empty everywhere.
 * The oracle folds every segment and checkpoint left in storage, so a
 * compaction that deletes anything a checkpoint does not cover shows up as
 * a device holding cells the oracle lacks, or as a lost edit.
 *
 * Devices also join mid-run with an empty database and bootstrap from a
 * snapshot when one is readable.
 *
 * 6. Storage rollback: once in some runs, storage loses every file written in
 *    the last few seconds. Writers republish what they lost, so devices still
 *    converge, and after healing no device reports a vanished file, except
 *    one whose put landed but reported failure, which its writer never
 *    knew it wrote. Device
 *    restores stop after a rollback, and a rollback is skipped when a lost
 *    file's writer no longer holds its content (it was restored from an older
 *    backup, or changed site id), since that loss is real and unrepairable.
 *
 * 7. Encrypted runs: segments that storage forges (plaintext, unknown key,
 *    or sealed under a guessed key) are refused by every device, never
 *    merged, and excluded from the oracle.
 *
 * 8. Mixed app versions: some devices start on an older schema that lacks a
 *    table and several columns, sync for a while, and upgrade mid-run or only
 *    at the end. Every device must match the oracle under the schema it has,
 *    and all of them under the newer one once upgraded. The newer app requires
 *    a column the older one does not write, so some rows stay hidden, and it
 *    inserts over them. Some rows name a parent that arrives late, or never.
 * 9. Nothing written is silently lost: every text put in a `preserve` column is
 *    the current value, or listed as a conflict on every device, or was
 *    replaced, deleted or resolved by a device that was showing it.
 * 10. Counters: the contributions add up to every change made, in runs without
 *    a restored backup.
 *
 * 11. Forgetting deletions (`forgetting`): devices stay away for longer, storage
 *    and clocks keep to the bounds the setting promises, and the oracle folds
 *    every file ever written, as if nothing had been forgotten. Devices must
 *    show the same rows and conflicts, and may lack only deleted rows. Texts
 *    that a device had not sent when it started again must be listed there.
 *
 * A restored backup whose own files storage does not list yet keeps its site
 * id, and then two databases write as one site. LWW columns still converge,
 * but counters and version tracking tell writers apart by site, so in those
 * runs only plain columns are compared, and 9 and 10 are not checked.
 *
 * About half the seeds run end-to-end encrypted with two keys, each device
 * sealing under one of them, as during a key rotation.
 */

import { DatabaseSync } from "node:sqlite";
import {
  DeaddropError,
  createDataset,
  enableForgetting,
  datasetRoot,
  rotateKey,
  decodeSegment,
  encodeSegment,
  counter,
  custom,
  lww,
  openSync,
  parseSegmentName,
  quoteIdentifier,
  type Cell,
  type FlushResult,
  type PullResult,
  type Keyring,
  type Schema,
  type SqlValue,
  type SyncEngine,
  type TestHooks,
} from "@deaddrop-sync/core";
import { nodeSqliteDriver } from "@deaddrop-sync/driver-node-sqlite";
import { canonicalRow, canonicalValue, cellKey, compareStamps, expectedConflicts, foldCells, foldVersions, isRegistered, projectRows } from "./oracle.ts";
import { Prng } from "./prng.ts";
import { DEFAULT_FAULTS, NO_FAULTS, SimFault, SimStore, type FaultRates } from "./sim-store.ts";
import { restoreDatabase, snapshotDatabase, type DatabaseSnapshot } from "./snapshot.ts";

export const SIM_SCHEMA: Schema = {
  items: { pk: "id", columns: { a: lww(), b: lww(), c: lww() } },
  // `label` is here from the start: a row the new version cannot show for want of a `kind` then holds text.
  tags: { pk: "id", columns: { name: lww(), label: lww({ preserve: true }) } },
};

/** What a newer version of the app registers. */
export const SIM_SCHEMA_NEXT: Schema = {
  items: {
    pk: "id",
    columns: {
      ...SIM_SCHEMA["items"]!.columns,
      d: lww(),
      body: lww({ preserve: true }),
      likes: counter(),
      // The earliest wins, except that a REAL loses to anything: not associative, on purpose.
      pick: custom((a, b) => (typeof a.value === "number" ? b : a)),
    },
  },
  tags: { pk: "id", columns: { ...SIM_SCHEMA["tags"]!.columns, kind: lww(), vote: custom((a, b) => (typeof a.value === "number" ? b : a)) } },
  notes: { pk: "id", columns: { item: lww(), text: lww({ preserve: true }) }, parent: { table: "items", column: "item" } },
};
const DEFAULTS = { "items.d": "dflt" };
const REQUIRED = ["tags.kind"];

const TABLE_SQL = `
CREATE TABLE items (id TEXT PRIMARY KEY, a, b, c, local_note TEXT);
CREATE TABLE tags (id TEXT PRIMARY KEY, name, label);
`;
const MIGRATION_SQL = `
ALTER TABLE items ADD COLUMN d DEFAULT 'dflt';
ALTER TABLE items ADD COLUMN body;
ALTER TABLE items ADD COLUMN likes INTEGER NOT NULL DEFAULT 0;
ALTER TABLE items ADD COLUMN pick;
CREATE TABLE notes (id TEXT PRIMARY KEY, item, text);
CREATE TABLE tags_next (id TEXT PRIMARY KEY, name, kind NOT NULL, label, vote);
INSERT INTO tags_next (id, name, label, kind) SELECT id, name, label, 'migrated' FROM tags;
DROP TABLE tags;
ALTER TABLE tags_next RENAME TO tags;
`;
const DATASET = "sim";
const KEYS = ["k0", "k1", "k2", "k3", "k4"];

export interface SimOptions {
  readonly seed: number;
  readonly devices?: number;
  readonly steps?: number;
  readonly hooks?: TestHooks;
  readonly faults?: FaultRates;
  /** Run end-to-end encrypted. Chosen by the seed when absent. */
  readonly encrypted?: boolean;
  /** Forget deletions, in a run long enough for it. */
  readonly forgetting?: boolean;
}

export interface SimResult {
  readonly seed: number;
  readonly ok: boolean;
  readonly failure?: string;
  readonly trace: readonly string[];
  readonly stats: { readonly segments: number; readonly faults: number; readonly restores: number; readonly restarts: number; readonly forgotten: number };
}

interface Device {
  readonly name: string;
  database: DatabaseSync;
  engine: SyncEngine;
  online: boolean;
  schema: Schema;
  clockOffsetMs: number;
  applied: ReadonlySet<string>;
  /** Its site id when `applied` was read. */
  site: string;
  /** The site id it took when it last started again. */
  restartedAs?: string;
  readonly backups: { readonly atStep: number; readonly snapshot: DatabaseSnapshot }[];
}

interface Witness {
  readonly device: string;
  readonly step: number;
  readonly cell: Cell;
  lost: boolean;
}

/** A text an app put in a `preserve` column. Every text is unique. */
interface Written {
  readonly device: string;
  readonly step: number;
  readonly value: string;
  lost: boolean;
}

class InvariantViolation extends Error {
  override name = "InvariantViolation";
}

export async function simulate(options: SimOptions): Promise<SimResult> {
  const rng = new Prng(options.seed);
  let now = 1_800_000_000_000;
  const store = new SimStore(rng, () => now);
  store.faults = options.faults ?? DEFAULT_FAULTS;
  const settleMs = store.settleTimeMs();
  const hooks = options.hooks ?? {};
  const trace: string[] = [];
  const witnesses: Witness[] = [];
  const written: Written[] = [];
  /** Texts replaced, deleted or resolved by a device that was showing them. */
  const acknowledged = new Set<string>();
  /** Every change made to a counter, by item. */
  const counted = new Map<string, bigint>();
  let faults = 0;
  let restores = 0;
  let restarts = 0;
  let forgotten = 0;
  let rolledBack = false;
  const forgetting = options.forgetting ?? false;
  // With more rows, more of them stay deleted for long enough.
  const ids = forgetting ? Array.from({ length: 14 }, (_, index) => `k${index}`) : KEYS;
  // The longest a file takes to show everywhere, and twice the clock offset below.
  const forgetSettings = { delayMs: settleMs + 1_000, expireAfterMs: 8_000 };
  const encrypted = options.encrypted ?? rng.chance(0.5);
  // Encrypted runs set the dataset up as an app would: create it with a
  // passphrase, then rotate once, so devices hold key files' keys k1 and k2.
  let keys: Readonly<Record<string, Uint8Array>> = {};
  if (encrypted) {
    store.faults = NO_FAULTS;
    const setup = store.view("setup", () => true);
    const kdf = { m: 8, t: 1, p: 1 };
    const created = await createDataset({ store: setup, dataset: DATASET, random: rng, passphrase: "sim", kdf });
    const rotated = await rotateKey({ store: setup, dataset: DATASET, random: rng, keyring: created.keyring!, passphrase: "sim", kdf });
    keys = rotated.keyring.keys;
    store.faults = options.faults ?? DEFAULT_FAULTS;
  }
  if (forgetting) {
    // Only for as long as `delayMs` may a file stay hidden.
    store.faults = NO_FAULTS;
    const setup = store.view("setup", () => true);
    if (!encrypted) await createDataset({ store: setup, dataset: DATASET, random: rng });
    await enableForgetting({ store: setup, dataset: DATASET, clock: { now: () => now }, ...forgetSettings });
    store.faults = { ...(options.faults ?? DEFAULT_FAULTS), listMissChance: 0 };
    // A device that does not see the setting yet could write over it, and nobody else knows it either.
    now += settleMs;
  }
  const currentKey = new Map<string, string>();
  const keyringFor = (name: string): Keyring | undefined =>
    encrypted ? { current: currentKey.get(name) ?? "k1", keys } : undefined;
  const fullKeyring: Keyring | undefined = encrypted ? { current: "k1", keys } : undefined;
  /** Keys of segments storage forged; they must never be merged. */
  const forged = new Set<string>();
  const log = (line: string) => {
    trace.push(line);
    if (trace.length > 400) trace.shift();
  };

  // Checkpoint and compact far more eagerly than the defaults, so runs exercise it.
  const checkpointEvery = rng.int(1, 5);
  const compactAfterMs = rng.pick([0, 500, 5_000]);
  const snapshotEvery = rng.int(2, 12);
  const open = async (name: string, database: DatabaseSync, schema: Schema): Promise<SyncEngine> => {
    // A backup from before the upgrade is migrated again.
    if (schema === SIM_SCHEMA_NEXT && !database.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'notes'").get()) database.exec(MIGRATION_SQL);
    return openSync({
      db: nodeSqliteDriver(database),
      store: store.view(name, () => devices.find((device) => device.name === name)?.online ?? true),
      schema,
      dataset: DATASET,
      random: rng,
      ...(encrypted ? { keyring: keyringFor(name)! } : {}),
      maxCellsPerSegment: 8,
      checkpointEvery,
      snapshotEvery,
      compactAfterMs,
      clock: { now: () => deviceClock(devices.find((device) => device.name === name)!) },
      testHooks: hooks,
    });
  };

  const devices: Device[] = [];
  const deviceCount = options.devices ?? rng.int(2, 5);
  const addDevice = async (): Promise<Device> => {
    const name = `d${devices.length}`;
    currentKey.set(name, rng.chance(0.5) ? "k1" : "k2");
    const database = new DatabaseSync(":memory:");
    database.exec(TABLE_SQL);
    const schema = rng.chance(0.4) ? SIM_SCHEMA : SIM_SCHEMA_NEXT;
    const device: Device = {
      name, database, engine: await open(name, database, schema), online: true, schema,
      clockOffsetMs: rng.chance(0.5) ? 0 : forgetting ? rng.int(-500, 500) : rng.int(-300_000, 300_000), applied: new Set(), site: "", backups: [],
    };
    devices.push(device);
    return device;
  };
  for (let index = 0; index < deviceCount; index += 1) await addDevice();

  const steps = options.steps ?? (forgetting ? 400 : 120);
  try {
    for (let step = 0; step < steps; step += 1) {
      now += rng.int(0, 400);
      if (encrypted && rng.chance(0.03)) forge(step);
      if (!rolledBack && !forgetting && rng.chance(0.005)) rollBackStorage(step);
      if (devices.length < 6 && rng.chance(0.02)) log(`${step} ${(await addDevice()).name} joins`);
      const device = rng.pick(devices);
      const roll = rng.float();
      if (roll < 0.45) {
        if (rng.chance(0.08)) await resolveRandomly(device, step);
        else editRandomly(device, step);
      } else if (roll < 0.8) {
        await runEngine(device, rng.pick(["pull", "flush", "sync"] as const), step);
      } else if (roll < 0.85) {
        if (rng.chance(0.4)) device.schema = SIM_SCHEMA_NEXT;
        device.engine = await open(device.name, device.database, device.schema);
        log(`${step} ${device.name} restart${device.schema === SIM_SCHEMA_NEXT ? "" : " (old schema)"}`);
      } else if (roll < 0.89) {
        device.backups.push({ atStep: step, snapshot: snapshotDatabase(device.database) });
        log(`${step} ${device.name} backup`);
      } else if (roll < 0.92 && device.backups.length > 0 && !rolledBack) {
        const backup = rng.pick(device.backups);
        for (const witness of witnesses) {
          if (witness.device === device.name && witness.step >= backup.atStep) witness.lost = true;
        }
        for (const text of written) {
          if (text.device === device.name && text.step >= backup.atStep) text.lost = true;
        }
        device.database.close();
        device.database = restoreDatabase(backup.snapshot);
        device.engine = await open(device.name, device.database, device.schema);
        device.applied = new Set();
        tellTime(device);
        restores += 1;
        log(`${step} ${device.name} restore from step ${backup.atStep}`);
      } else if (roll < 0.96) {
        device.online = !device.online;
        log(`${step} ${device.name} ${device.online ? "online" : "offline"}`);
      } else if (!forgetting) {
        device.clockOffsetMs += rng.int(-120_000, 30_000);
        log(`${step} ${device.name} clock jump to offset ${device.clockOffsetMs}`);
      }
    }

    // Heal everything, then sync to a fixpoint.
    store.faults = NO_FAULTS;
    for (const device of devices) device.online = true;
    if (forgetting) await addDevice();
    await syncToFixpoint();
    if (forgetting) {
      // Until the last deletions are old enough, and one device more, which has only storage to go by.
      for (let round = 0; round < 16; round += 1) {
        now += settleMs;
        for (const device of devices) await syncOne(device);
      }
      await addDevice();
      await syncToFixpoint();
    }
    for (const device of devices) {
      // A put that landed but reported failure leaves a file its writer never
      // recorded. If the writer never saw it either and storage then loses it,
      // readers that saw it are right to keep reporting it until the writer's
      // next checkpoint covers its seq.
      await device.engine.pull();
      const keys = readAll(device.database, "SELECT key FROM deaddrop_vanished")
        .map((row) => String(row["key"])).filter((key) => !store.landedButFailed.has(key) || writerKnows(key));
      if (keys.length > 0) {
        throw new InvariantViolation(`${device.name} still reports ${keys.length} vanished files after healing: ${keys.join(", ")}`);
      }
    }
    let segments = await checkFinalState();
    if (devices.some((device) => device.schema !== SIM_SCHEMA_NEXT)) {
      // The last devices upgrade; what they had parked must now show.
      for (const device of devices) {
        device.schema = SIM_SCHEMA_NEXT;
        device.engine = await open(device.name, device.database, device.schema);
      }
      await syncToFixpoint();
      segments = await checkFinalState();
    }
    if (!siteShared()) checkNothingSilentlyLost(await Promise.all(devices.map(async (device) => ({ name: device.name, shown: await shownTexts(device) }))));
    return { seed: options.seed, ok: true, trace, stats: { segments, faults, restores, restarts, forgotten } };
  } catch (error) {
    const failure = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
    return { seed: options.seed, ok: false, failure, trace, stats: { segments: 0, faults, restores, restarts, forgotten } };
  } finally {
    for (const device of devices) device.database.close();
  }

  async function syncToFixpoint(): Promise<void> {
    let settled = false;
    for (let round = 0; round < 60 && !settled; round += 1) {
      now += settleMs;
      settled = round > 0;
      for (const device of devices) {
        const result = await syncOne(device);
        if (result.pull.unreadable > 0 || result.pull.tooNew > 0) {
          throw new InvariantViolation(`${device.name} still has unreadable segments after healing`);
        }
        if (round > 0 && result.pull.rejected !== forged.size) {
          throw new InvariantViolation(`${device.name} rejected ${result.pull.rejected} segments, but storage forged ${forged.size}`);
        }
        if (result.pull.applied > 0 || result.flush.cells > 0) settled = false;
      }
    }
    if (!settled) throw new InvariantViolation("devices did not reach a fixpoint");
  }

  async function syncOne(device: Device) {
    tellTime(device);
    const result = await device.engine.sync();
    await noteForgetting(device, result.pull, result.flush);
    checkFrontier(device);
    return result;
  }

  /** The engine goes by the time the triggers see. Runs without forgetting only tell it before an edit. */
  function tellTime(device: Device): void {
    if (forgetting) device.database.prepare("UPDATE deaddrop_site SET clock_ms = ? WHERE id = 1").run(deviceClock(device));
  }

  async function noteForgetting(device: Device, pull?: PullResult, flush?: FlushResult): Promise<void> {
    forgotten += flush?.forgotten ?? 0;
    if (pull?.restarted || flush?.restarted) await noteRestart(device);
  }

  async function noteRestart(device: Device): Promise<void> {
    if (device.restartedAs === siteOf(device)) return;
    device.restartedAs = siteOf(device);
    restarts += 1;
    device.applied = new Set();
    // What it had not sent is gone from its rows, but must be listed.
    const sent = everWritten();
    const winners = foldCells(sent);
    for (const witness of witnesses) {
      if (witness.device !== device.name) continue;
      const winner = winners.get(cellKey(witness.cell));
      if (!winner || compareStamps(winner, witness.cell) < 0) witness.lost = true;
    }
    const published = new Set(sent.map((cell) => cell.value));
    const listed = new Set((await device.engine.conflicts()).filter((conflict) => conflict.unsent).map((conflict) => conflict.value));
    for (const text of written) {
      if (text.device !== device.name || text.lost || published.has(text.value)) continue;
      if (!acknowledged.has(text.value) && !listed.has(text.value)) throw new InvariantViolation(`${device.name} started again and dropped text ${text.value}`);
      text.lost = true;
    }
  }

  function everWritten(): Cell[] {
    const root = `${datasetRoot(DATASET)}/sites/`;
    return [...store.history].flatMap(([key, bytes]) => {
      const [site, , name] = key.startsWith(root) ? key.slice(root.length).split("/") : [];
      if (!site || !name || parseSegmentName(name)?.kind !== "seg") return [];
      return decodeSegment(bytes, { dataset: DATASET, site, name }, fullKeyring).cells;
    });
  }

  /** Every text in a `preserve` column this device shows its user, as a value or as a conflict, or will once the row stops waiting. */
  async function shownTexts(device: Device): Promise<Set<SqlValue>> {
    const current = readAll(device.database, `SELECT body AS v FROM items UNION ALL SELECT text FROM notes UNION ALL SELECT label FROM tags
      UNION ALL SELECT c.value FROM deaddrop_waiting w JOIN deaddrop_cells c ON c.tbl = w.tbl AND c.pk = w.pk AND c.col IN ('text', 'label')`).map((row) => row["v"]!);
    return new Set([...current, ...(await device.engine.conflicts()).map((conflict) => conflict.value)]);
  }

  function checkNothingSilentlyLost(shown: readonly { name: string; shown: ReadonlySet<SqlValue> }[]): void {
    for (const { device, step, value, lost } of written) {
      if (lost || acknowledged.has(value)) continue;
      for (const reader of shown) {
        if (!reader.shown.has(value)) throw new InvariantViolation(`${reader.name} lost text ${value}, written by ${device} at step ${step}, without a trace`);
      }
    }
    if (restores > 0 || restarts > 0) return;
    for (const device of devices) {
      for (const row of readAll(device.database, "SELECT id, likes FROM items")) {
        const expected = counted.get(String(row["id"])) ?? 0n;
        if (row["likes"] !== expected) throw new InvariantViolation(`${device.name} counts ${String(row["likes"])} likes for ${String(row["id"])}, not ${expected}`);
      }
    }
  }

  async function resolveRandomly(device: Device, step: number): Promise<void> {
    const conflicts = await device.engine.conflicts();
    if (conflicts.length === 0) return;
    const conflict = rng.pick(conflicts);
    await device.engine.resolveConflict(conflict);
    if (!conflict.unsent) acknowledged.add(String(conflict.value));
    log(`${step} ${device.name} resolves ${conflict.table}/${String(conflict.pk)}.${conflict.column} ${String(conflict.value)}`);
  }

  /** Whether the device that wrote `key` recorded it or applied it. */
  function writerKnows(key: string): boolean {
    const site = key.slice(`${datasetRoot(DATASET)}/sites/`.length).split("/")[0];
    return devices.some((device) => {
      const row = device.database.prepare("SELECT site_id FROM deaddrop_site WHERE id = 1").get() as { site_id: string } | undefined;
      return row?.site_id === site && device.database.prepare(
        "SELECT 1 FROM deaddrop_applied WHERE key = ? UNION SELECT 1 FROM deaddrop_written WHERE key = ? AND landed = 1").get(key, key) !== undefined;
    });
  }

  /** Storage loses every file written in the last few seconds, unless a writer could not republish one. */
  function rollBackStorage(step: number): void {
    const root = `${datasetRoot(DATASET)}/sites/`;
    const since = now - rng.int(0, 3_000);
    const sites = new Map(devices.map((device) => {
      const row = device.database.prepare("SELECT site_id, last_seq FROM deaddrop_site WHERE id = 1").get() as { site_id: string; last_seq: number } | undefined;
      return [row?.site_id ?? "", Number(row?.last_seq ?? 0)] as const;
    }));
    const doomed = [...store.allObjects().keys()].filter((key) => key.startsWith(root) && !forged.has(key));
    for (const key of doomed) {
      const [site, , name] = key.slice(root.length).split("/");
      const parsed = name ? parseSegmentName(name) : undefined;
      if (!parsed || !site || parsed.kind === "snap") continue;
      // Only files written in the window matter; the store knows which, so ask it below.
      if (!store.writtenSince(key, since)) continue;
      const lastSeq = sites.get(site);
      if (lastSeq === undefined || parsed.seq > lastSeq) {
        log(`${step} storage rollback skipped: ${key} could not be republished`);
        return;
      }
    }
    const lost = store.rollBack(root, since);
    for (const key of lost) forged.delete(key);
    rolledBack = true;
    log(`${step} storage rolls back ${now - since} ms, losing ${lost.length} files`);
  }

  /** Storage forges a segment that would win every cell it touches if it were merged. */
  function forge(step: number): void {
    const site = Array.from(rng.bytes(16), (byte) => byte.toString(16).padStart(2, "0")).join("");
    const pk = rng.pick(ids);
    const hlc = 1n << 62n;
    const cells: Cell[] = [
      { table: "items", pk, column: "-", hlc, site, value: 1n },
      ...["a", "b", "c"].map((column) => ({ table: "items", pk, column, hlc, site, value: "forged" })),
    ];
    // A file under a key this device does not hold may be real, so an expired device waits for the key.
    const kind = rng.int(0, forgetting ? 1 : 2);
    const guessed = { current: "k1", keys: { k1: rng.bytes(32) } };
    const unknown = { current: "evil", keys: { evil: rng.bytes(32) } };
    const encoded = encodeSegment({ dataset: DATASET, site, seq: 1, cells },
      kind === 0 ? undefined : { keyring: kind === 1 ? guessed : unknown, random: rng });
    const key = `${datasetRoot(DATASET)}/sites/${site}/seg/${encoded.name}`;
    store.inject(key, encoded.bytes);
    forged.add(key);
    log(`${step} storage forges ${["plaintext", "guessed-key", "unknown-key"][kind]} segment ${key}`);
  }

  function deviceClock(device: Device): number {
    // Wall clocks may jump backwards; the HLC must cope.
    return Math.max(0, now + device.clockOffsetMs);
  }

  function editRandomly(device: Device, step: number): void {
    const { database } = device;
    database.prepare("UPDATE deaddrop_site SET clock_ms = ? WHERE id = 1").run(deviceClock(device));
    const { schema } = device;
    const roll = rng.float();
    const table = roll < 0.6 ? "items" : roll < 0.8 || !schema["notes"] ? "tags" : "notes";
    const spec = schema[table]!;
    const columns = Object.keys(spec.columns);
    const pk = rng.pick(ids);
    const [before] = readAll(database, `SELECT * FROM ${table} WHERE id = '${pk}'`);
    const exists = before !== undefined;
    const texts = columns.filter((column) => { const policy = spec.columns[column]!; return policy.kind === "lww" && policy.preserve; });
    /** What the user of this device was looking at, and replaced or deleted. */
    const replaces = (chosen: readonly string[]) => {
      for (const column of texts) if (before && chosen.includes(column)) acknowledged.add(String(before[column]));
    };
    const valueFor = (column: string): SqlValue => {
      if (texts.includes(column)) {
        if (rng.chance(0.1)) return null;
        const value = `text-${written.length}`;
        written.push({ device: device.name, step, value, lost: false });
        return value;
      }
      if (column === "likes") return ((before?.["likes"] as bigint | undefined) ?? 0n) + BigInt(rng.int(-3, 5));
      if (column === "item") {
        const items = readAll(database, "SELECT id FROM items ORDER BY id");
        if (rng.chance(0.15)) return rng.pick([...ids, "nowhere"]);
        return items.length > 0 && rng.chance(0.8) ? rng.pick(items)["id"]! : null;
      }
      if (column === "kind") return `kind-${rng.int(0, 3)}`;
      return randomValue();
    };
    const values = (chosen: readonly string[]) => { replaces(chosen); return chosen.map(valueFor); };
    const insert = (verb: string) => ({
      sql: `${verb} INTO ${table} (id, ${columns.join(", ")}) VALUES (?, ${columns.map(() => "?").join(", ")})`,
      params: [pk, ...values(columns)],
    });
    const statements: { sql: string; params: SqlValue[] }[] = [];
    if (!exists) {
      statements.push(insert("INSERT"));
    } else {
      const roll = rng.float();
      if (roll < 0.6) {
        const chosen = columns.filter(() => rng.chance(0.6));
        if (chosen.length === 0) chosen.push(rng.pick(columns));
        statements.push({
          sql: `UPDATE ${table} SET ${chosen.map((column) => `${column} = ?`).join(", ")} WHERE id = ?`,
          params: [...values(chosen), pk],
        });
      } else if (roll < 0.65) {
        statements.push(insert("INSERT OR REPLACE"));
      } else if (roll < 0.85) {
        replaces(texts);
        statements.push({ sql: `DELETE FROM ${table} WHERE id = ?`, params: [pk] });
      } else {
        statements.push({ sql: `DELETE FROM ${table} WHERE id = ?`, params: [pk] });
        statements.push(insert("INSERT"));
      }
    }
    for (const statement of statements) {
      const contribution = () => (columns.includes("likes")
        ? readAll(database, `SELECT coalesce(sum(value), 0) AS n FROM deaddrop_cells WHERE tbl = 'items' AND pk = '${pk}' AND col LIKE 'likes+%'`)[0]!["n"] as bigint : 0n);
      const start = contribution();
      // An insert replaces the count of a row that was known here, and adds to one that was not.
      const known = readAll(database, `SELECT 1 FROM deaddrop_cells WHERE tbl = 'items' AND pk = '${pk}' AND col = '-'`).length > 0;
      const inserted = statement.sql.startsWith("INSERT") && columns.includes("likes") ? statement.params[1 + columns.indexOf("likes")] as bigint : undefined;
      database.prepare(statement.sql).run(...statement.params);
      const [after] = columns.includes("likes") ? readAll(database, `SELECT likes FROM items WHERE id = '${pk}'`) : [];
      // What the app sees must equal what will be synced, whatever the statement did.
      if (after && after["likes"] !== contribution()) throw new InvariantViolation(`${device.name} shows ${String(after["likes"])} likes for ${pk}, but recorded ${contribution()}`);
      counted.set(pk, (counted.get(pk) ?? 0n) + (inserted === undefined ? contribution() - start : inserted - (known ? start : 0n)));
      recordWitnesses(device, table, pk, step);
    }
    log(`${step} ${device.name} edit ${statements.map((statement) => statement.sql.split(" ")[0]).join("+")} ${table}/${pk}`);
  }

  function recordWitnesses(device: Device, table: string, pk: string, step: number): void {
    const statement = device.database.prepare(
      `SELECT tbl, pk, col, hlc, site, value FROM deaddrop_cells
       WHERE tbl = ? AND pk = ? AND hlc = (SELECT hlc FROM deaddrop_site WHERE id = 1)`,
    );
    statement.setReadBigInts(true);
    for (const row of statement.all(table, pk) as Record<string, SqlValue>[]) {
      witnesses.push({ device: device.name, step, cell: toCell(row), lost: false });
    }
  }

  async function runEngine(device: Device, operation: "pull" | "flush" | "sync", step: number): Promise<void> {
    tellTime(device);
    const standing = () => device.database.prepare("SELECT site_id, synced_at, (SELECT count(*) FROM deaddrop_dirty) AS dirty FROM deaddrop_site, deaddrop_life").get() as { site_id: string; synced_at: number | null; dirty: number };
    const before = standing();
    try {
      const result = await device.engine[operation]();
      await noteForgetting(device, "pull" in result ? result.pull : "applied" in result ? result : undefined, "flush" in result ? result.flush : "cells" in result ? result : undefined);
      log(`${step} ${device.name} ${operation} ${JSON.stringify(result, (_, value) => typeof value === "bigint" ? String(value) : value)}`);
    } catch (error) {
      // A partial read of dataset.cbor or a key file makes flush refuse to write.
      const partialRead = error instanceof DeaddropError && error.code === "DEADDROP_FORMAT" && operation !== "pull";
      // So does one that is missing, or is read partly, for a device that has rows but is new. Only a dataset that forgets has more to wait for.
      const notReady = error instanceof DeaddropError && error.code === "DEADDROP_NOT_READY" && (forgetting || error.message.includes("dataset.cbor"));
      if (!(error instanceof SimFault) && !partialRead && !notReady) throw error;
      faults += 1;
      log(`${step} ${device.name} ${operation} fault: ${error.message}`);
      // It may have started again before the fault, which leaves nothing pending. A copy that joins keeps what it had.
      // The next result says so too, but by then there may be new edits.
      const after = standing();
      if (after.site_id !== before.site_id && after.synced_at !== before.synced_at && after.dirty === 0) await noteRestart(device);
    }
    checkFrontier(device);
  }

  function checkFrontier(device: Device): void {
    const root = `${datasetRoot(DATASET)}/sites/`;
    const applied = new Set(readAll(device.database, "SELECT key FROM deaddrop_applied").map((row) => String(row["key"])));
    const parse = (key: string) => {
      const [site, , name] = key.slice(root.length).split("/");
      const parsed = name ? parseSegmentName(name) : undefined;
      return parsed && site ? { site, ...parsed } : undefined;
    };
    for (const key of device.applied) {
      if (applied.has(key)) continue;
      const dropped = parse(key);
      if (!dropped) throw new InvariantViolation(`${device.name} forgot applied file ${key}`);
      if (dropped.kind === "snap") continue;
      // A copy that took a new site id reads every file again that is still there.
      if (device.site !== siteOf(device) && store.allObjects().has(key)) continue;
      const explained = [...applied].some((other) => {
        const checkpoint = parse(other);
        return other !== key && checkpoint?.kind === "ckpt" && checkpoint.site === dropped.site && checkpoint.seq >= dropped.seq;
      });
      if (!explained) throw new InvariantViolation(`${device.name} forgot applied file ${key}, which no applied checkpoint explains`);
    }
    device.applied = applied;
    device.site = siteOf(device);
  }


  function randomValue(): SqlValue {
    const roll = rng.int(0, 7);
    switch (roll) {
      case 0: return null;
      case 1: return BigInt(rng.int(-3, 3));
      case 2: return BigInt(rng.int(0, 0x3fffffff)) * 0x1_0000_0000n + BigInt(rng.u32());
      case 3: return rng.int(-8, 8) / 4 + 0.125;
      case 4: return rng.pick(["", "x", "y", "é", "😀", "z\u0000z"]);
      case 5: return rng.bytes(rng.int(0, 4));
      default: return `v${rng.int(0, 3)}`;
    }
  }

  function siteOf(device: Device): string {
    return String((device.database.prepare("SELECT site_id FROM deaddrop_site WHERE id = 1").get() as { site_id: string }).site_id);
  }

  /** Whether two databases wrote as one site: it then used some segment seq twice. */
  function siteShared(): boolean {
    return [...store.segmentNames.values()].some((names) => names.size > 1);
  }

  /** The columns of a schema that promise to converge even when two databases share a site id. */
  function comparable(schema: Schema): Schema {
    if (!siteShared()) return schema;
    return Object.fromEntries(Object.entries(schema).map(([table, spec]) =>
      [table, { ...spec, columns: Object.fromEntries(Object.entries(spec.columns).filter(([, policy]) => policy.kind !== "custom")) }]));
  }

  async function checkFinalState(): Promise<number> {
    const root = `${datasetRoot(DATASET)}/sites/`;
    const cells: Cell[] = forgetting ? everWritten() : [];
    let segments = 0;
    for (const [key, bytes] of store.allObjects()) {
      if (!key.startsWith(root)) continue;
      const [site, folder, name] = key.slice(root.length).split("/");
      const parsed = name ? parseSegmentName(name) : undefined;
      if (!site || !parsed || parsed.kind === "snap" || folder !== parsed.kind || forged.has(key)) continue;
      try {
        const decoded = decodeSegment(bytes, { dataset: DATASET, site, name: name! }, fullKeyring).cells;
        if (!forgetting) cells.push(...decoded);
        segments += 1;
      } catch (error) {
        if (!(error instanceof DeaddropError)) throw error;
        throw new InvariantViolation(`storage holds an invalid file ${key}: ${error.message}`);
      }
    }
    const winners = foldCells(cells);

    for (const witness of witnesses) {
      if (witness.lost) continue;
      // A restored copy moves what it had not published to its new site id: counter changes
      // to another cell, and values with their time, so only that can be compared.
      const moved = !devices.some((device) => siteOf(device) === witness.cell.site);
      if (moved && witness.cell.column.includes("+")) continue;
      const winner = winners.get(cellKey(witness.cell));
      if (!winner || (moved ? winner.hlc < witness.cell.hlc : compareStamps(winner, witness.cell) < 0)) {
        throw new InvariantViolation(
          `edit lost: ${witness.device} step ${witness.step} ${cellKey(witness.cell).replaceAll("\u0000", "/")}`);
      }
    }

    const losers = (schema: Schema, from: readonly Cell[]) => foldVersions(schema, from)
      .flatMap((entry) => entry.losers.map((cell) => `${cellKey(entry)}\u0000${cell.hlc}\u0000${cell.site}\u0000${canonicalValue(cell.value)}`)).sort();
    const expected = new Map([...new Set(devices.map((device) => device.schema))].map((schema) => [schema, {
      ...projectRows(comparable(schema), cells, DEFAULTS, REQUIRED),
      // Lost versions are compared below: a device may also hold ones that no longer matter.
      cells: [...winners.values()].filter((cell) => isRegistered(schema, cell) && !cell.column.includes("!")).map(canonicalCell).sort(),
      losers: losers(schema, cells),
      conflicts: expectedConflicts(schema, cells),
    }]));

    // Written once its writer had to know that the parent is deleted, so by then the parent may be
    // forgotten. A row that names no parent the device knows is hidden, except where it was written.
    const heardWithin = BigInt(forgetSettings.expireAfterMs + forgetSettings.delayMs) << 16n;
    const lateChildren = !forgetting ? [] : [...winners.values()].filter((cell) => {
      const parent = cell.table === "notes" && cell.column === "item" ? winners.get(cellKey({ table: "items", pk: cell.value, column: "-" })) : undefined;
      return parent?.value === 0n && cell.hlc > parent.hlc + heardWithin;
    }).map((cell) => `${canonicalValue(cell.pk)}|`);
    const isLate = (table: string, row: string) => table === "notes" && lateChildren.some((child) => row.startsWith(child));

    for (const device of devices) {
      const { rows: expectedRows, orphans, cells: allCells, losers: allLosers, conflicts: expectedList } = expected.get(device.schema)!;
      const dirty = device.database.prepare("SELECT count(*) AS n FROM deaddrop_dirty").get() as { n: number };
      if (dirty.n !== 0) throw new InvariantViolation(`${device.name} still has ${dirty.n} pending cells`);
      const held = readAll(device.database, "SELECT tbl, pk, col, hlc, site, value FROM deaddrop_cells").map(toCell);
      const actualCells = held.filter((cell) => !cell.column.includes("!")).map(canonicalCell).sort();
      const rowOf = (key: string) => key.split("\u0000").slice(0, 2).join("\u0000");
      const heldRows = new Set(actualCells.map(rowOf));
      /** Rows it forgot: only deleted ones may go. */
      const gone = new Set(forgetting ? [...winners.values()].filter((cell) => cell.column === "-" && cell.value === 0n).map((cell) => rowOf(cellKey(cell))).filter((row) => !heldRows.has(row)) : []);
      const [expectedCells, expectedLosers] = [allCells, allLosers].map((keys) => keys.filter((key) => !gone.has(rowOf(key)))) as [string[], string[]];
      const heldLosers = losers(device.schema, held);
      if (!siteShared() && heldLosers.join("\n") !== expectedLosers.join("\n")) {
        throw new InvariantViolation(`${device.name} holds other losing values than the oracle:\n  got      ${heldLosers.join(" ; ")}\n  expected ${expectedLosers.join(" ; ")}`);
      }
      const listed = (await device.engine.conflicts()).filter((conflict) => !conflict.unsent).map((conflict) =>
        [conflict.table, canonicalValue(conflict.pk), conflict.column, canonicalValue(conflict.value)].join("/")).sort();
      if (!siteShared() && listed.join("\n") !== expectedList.join("\n")) {
        throw new InvariantViolation(`${device.name} lists other conflicts than the oracle:\n  got      ${listed.join(" ; ")}\n  expected ${expectedList.join(" ; ")}`);
      }
      if (actualCells.join("\n") !== expectedCells.join("\n")) {
        const extra = actualCells.filter((cell) => !expectedCells.includes(cell)).slice(0, 3);
        const missing = expectedCells.filter((cell) => !actualCells.includes(cell)).slice(0, 3);
        throw new InvariantViolation(`${device.name} deaddrop_cells differ from the oracle (${actualCells.length} vs ${expectedCells.length} cells)\n  device has ${extra.join(" ; ")}\n  oracle has ${missing.join(" ; ")}`);
      }
      for (const [table, spec] of Object.entries(comparable(device.schema))) {
        const columns = [spec.pk, ...Object.keys(spec.columns)].map(quoteIdentifier).join(", ");
        const actual = readAll(device.database, `SELECT ${columns} FROM ${quoteIdentifier(table)}`)
          .map((row) => canonicalRow(Object.values(row))).filter((row) => !orphans[table]!.includes(row) && !isLate(table, row)).sort();
        const expected = (expectedRows[table] ?? []).filter((row) => !isLate(table, row));
        if (actual.join("\n") !== expected.join("\n")) {
          throw new InvariantViolation(`${device.name} table ${table} differs from the oracle:\n  got      ${actual.join(" ; ")}\n  expected ${expected.join(" ; ")}`);
        }
      }
    }
    return segments;
  }
}

function readAll(database: DatabaseSync, sql: string): Record<string, SqlValue>[] {
  const statement = database.prepare(sql);
  statement.setReadBigInts(true);
  return statement.all() as Record<string, SqlValue>[];
}

function toCell(row: Record<string, SqlValue>): Cell {
  return {
    table: String(row["tbl"]),
    pk: row["pk"] ?? null,
    column: String(row["col"]),
    hlc: row["hlc"] as bigint,
    site: String(row["site"]),
    value: row["value"] ?? null,
  };
}

function canonicalCell(cell: Cell): string {
  return `${cellKey(cell)}\u0000${cell.hlc}\u0000${cell.site}\u0000${canonicalValue(cell.value)}`;
}
