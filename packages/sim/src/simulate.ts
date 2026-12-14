/**
 * Deterministic simulation: several devices, each with a real SQLite database
 * and the real sync engine, sharing one faulty `SimStore`. One seed fixes every
 * choice, so any failure replays exactly with `BYOB_SEED=<seed>`.
 *
 * After a random run of edits, syncs, crashes, restores, clock jumps and
 * outages, all faults are healed and every device syncs to a fixpoint. Then:
 *
 * 1. Convergence and oracle: every device's app tables equal the projection
 *    of an independent TypeScript fold over every segment in storage, and its
 *    `byob_cells` equal that fold's winners exactly.
 * 2. Durability: every local edit that was not undone by restoring a backup
 *    is in storage, or superseded by a winning stamp.
 * 3. No echo: the engine asserts this itself on every apply.
 * 4. Frontiers only forget what is safe to forget: a device drops an applied
 *    file only when a checkpoint of the same site that it also applied has
 *    an equal or higher seq, or when the file is a snapshot. Restoring a
 *    backup is the exception.
 * 5. Nothing is left pending: `byob_dirty` is empty everywhere.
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
 * About half the seeds run end-to-end encrypted with two keys, each device
 * sealing under one of them, as during a key rotation.
 */

import { DatabaseSync } from "node:sqlite";
import {
  ByobError,
  createDataset,
  datasetRoot,
  rotateKey,
  decodeSegment,
  encodeSegment,
  lww,
  openSync,
  parseSegmentName,
  quoteIdentifier,
  type Cell,
  type Keyring,
  type Schema,
  type SqlValue,
  type SyncEngine,
  type TestHooks,
} from "@byob-sync/core";
import { nodeSqliteDriver } from "@byob-sync/driver-node-sqlite";
import { canonicalRow, canonicalValue, cellKey, compareStamps, foldCells, projectRows } from "./oracle.ts";
import { Prng } from "./prng.ts";
import { DEFAULT_FAULTS, NO_FAULTS, SimFault, SimStore, type FaultRates } from "./sim-store.ts";
import { restoreDatabase, snapshotDatabase, type DatabaseSnapshot } from "./snapshot.ts";

export const SIM_SCHEMA: Schema = {
  items: { pk: "id", columns: { a: lww(), b: lww(), c: lww() } },
  tags: { pk: "id", columns: { name: lww() } },
};

const TABLE_SQL = `
CREATE TABLE items (id TEXT PRIMARY KEY, a, b, c, local_note TEXT);
CREATE TABLE tags (id TEXT PRIMARY KEY, name);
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
}

export interface SimResult {
  readonly seed: number;
  readonly ok: boolean;
  readonly failure?: string;
  readonly trace: readonly string[];
  readonly stats: { readonly segments: number; readonly faults: number; readonly restores: number };
}

interface Device {
  readonly name: string;
  database: DatabaseSync;
  engine: SyncEngine;
  online: boolean;
  clockOffsetMs: number;
  applied: ReadonlySet<string>;
  readonly backups: { readonly atStep: number; readonly snapshot: DatabaseSnapshot }[];
}

interface Witness {
  readonly device: string;
  readonly step: number;
  readonly cell: Cell;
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
  let faults = 0;
  let restores = 0;
  let rolledBack = false;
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
  const open = async (name: string, database: DatabaseSync): Promise<SyncEngine> =>
    openSync({
      db: nodeSqliteDriver(database),
      store: store.view(name, () => devices.find((device) => device.name === name)?.online ?? true),
      schema: SIM_SCHEMA,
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

  const devices: Device[] = [];
  const deviceCount = options.devices ?? rng.int(2, 5);
  const addDevice = async (): Promise<Device> => {
    const name = `d${devices.length}`;
    currentKey.set(name, rng.chance(0.5) ? "k1" : "k2");
    const database = new DatabaseSync(":memory:");
    database.exec(TABLE_SQL);
    const device: Device = {
      name, database, engine: await open(name, database), online: true,
      clockOffsetMs: rng.chance(0.5) ? 0 : rng.int(-300_000, 300_000), applied: new Set(), backups: [],
    };
    devices.push(device);
    return device;
  };
  for (let index = 0; index < deviceCount; index += 1) await addDevice();

  const steps = options.steps ?? 120;
  try {
    for (let step = 0; step < steps; step += 1) {
      now += rng.int(0, 400);
      if (encrypted && rng.chance(0.03)) forge(step);
      if (!rolledBack && rng.chance(0.005)) rollBackStorage(step);
      if (devices.length < 6 && rng.chance(0.02)) log(`${step} ${(await addDevice()).name} joins`);
      const device = rng.pick(devices);
      const roll = rng.float();
      if (roll < 0.45) {
        editRandomly(device, step);
      } else if (roll < 0.8) {
        await runEngine(device, rng.pick(["pull", "flush", "sync"] as const), step);
      } else if (roll < 0.85) {
        device.engine = await open(device.name, device.database);
        log(`${step} ${device.name} restart`);
      } else if (roll < 0.89) {
        device.backups.push({ atStep: step, snapshot: snapshotDatabase(device.database) });
        log(`${step} ${device.name} backup`);
      } else if (roll < 0.92 && device.backups.length > 0 && !rolledBack) {
        const backup = rng.pick(device.backups);
        for (const witness of witnesses) {
          if (witness.device === device.name && witness.step >= backup.atStep) witness.lost = true;
        }
        device.database.close();
        device.database = restoreDatabase(backup.snapshot);
        device.engine = await open(device.name, device.database);
        device.applied = new Set();
        restores += 1;
        log(`${step} ${device.name} restore from step ${backup.atStep}`);
      } else if (roll < 0.96) {
        device.online = !device.online;
        log(`${step} ${device.name} ${device.online ? "online" : "offline"}`);
      } else {
        device.clockOffsetMs += rng.int(-120_000, 30_000);
        log(`${step} ${device.name} clock jump to offset ${device.clockOffsetMs}`);
      }
    }

    // Heal everything, then sync to a fixpoint.
    store.faults = NO_FAULTS;
    for (const device of devices) device.online = true;
    let settled = false;
    for (let round = 0; round < 12 && !settled; round += 1) {
      now += settleMs;
      settled = round > 0;
      for (const device of devices) {
        const result = await device.engine.sync();
        checkFrontier(device);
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
    for (const device of devices) {
      // A put that landed but reported failure leaves a file its writer never
      // recorded. If the writer never saw it either and storage then loses it,
      // readers that saw it are right to keep reporting it until the writer's
      // next checkpoint covers its seq.
      await device.engine.pull();
      const keys = readAll(device.database, "SELECT key FROM byob_vanished")
        .map((row) => String(row["key"])).filter((key) => !store.landedButFailed.has(key) || writerKnows(key));
      if (keys.length > 0) {
        throw new InvariantViolation(`${device.name} still reports ${keys.length} vanished files after healing: ${keys.join(", ")}`);
      }
    }
    const segments = checkFinalState();
    return { seed: options.seed, ok: true, trace, stats: { segments, faults, restores } };
  } catch (error) {
    const failure = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
    return { seed: options.seed, ok: false, failure, trace, stats: { segments: 0, faults, restores } };
  } finally {
    for (const device of devices) device.database.close();
  }

  /** Whether the device that wrote `key` recorded it or applied it. */
  function writerKnows(key: string): boolean {
    const site = key.slice(`${datasetRoot(DATASET)}/sites/`.length).split("/")[0];
    return devices.some((device) => {
      const row = device.database.prepare("SELECT site_id FROM byob_site WHERE id = 1").get() as { site_id: string } | undefined;
      return row?.site_id === site && device.database.prepare(
        "SELECT 1 FROM byob_applied WHERE key = ? UNION SELECT 1 FROM byob_written WHERE key = ? AND landed = 1").get(key, key) !== undefined;
    });
  }

  /** Storage loses every file written in the last few seconds, unless a writer could not republish one. */
  function rollBackStorage(step: number): void {
    const root = `${datasetRoot(DATASET)}/sites/`;
    const since = now - rng.int(0, 3_000);
    const sites = new Map(devices.map((device) => {
      const row = device.database.prepare("SELECT site_id, last_seq FROM byob_site WHERE id = 1").get() as { site_id: string; last_seq: number } | undefined;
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
    const pk = rng.pick(KEYS);
    const hlc = 1n << 62n;
    const cells: Cell[] = [
      { table: "items", pk, column: "-", hlc, site, value: 1n },
      ...["a", "b", "c"].map((column) => ({ table: "items", pk, column, hlc, site, value: "forged" })),
    ];
    const kind = rng.int(0, 2);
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
    database.prepare("UPDATE byob_site SET clock_ms = ? WHERE id = 1").run(deviceClock(device));
    const table = rng.chance(0.7) ? "items" : "tags";
    const columns = Object.keys(SIM_SCHEMA[table]!.columns);
    const pk = rng.pick(KEYS);
    const exists = database.prepare(`SELECT 1 FROM ${table} WHERE id = ?`).get(pk) !== undefined;
    const statements: { sql: string; params: SqlValue[] }[] = [];
    if (!exists) {
      statements.push({
        sql: `INSERT INTO ${table} (id, ${columns.join(", ")}) VALUES (?, ${columns.map(() => "?").join(", ")})`,
        params: [pk, ...columns.map(() => randomValue())],
      });
    } else {
      const roll = rng.float();
      if (roll < 0.6) {
        const chosen = columns.filter(() => rng.chance(0.6));
        if (chosen.length === 0) chosen.push(rng.pick(columns));
        statements.push({
          sql: `UPDATE ${table} SET ${chosen.map((column) => `${column} = ?`).join(", ")} WHERE id = ?`,
          params: [...chosen.map(() => randomValue()), pk],
        });
      } else if (roll < 0.85) {
        statements.push({ sql: `DELETE FROM ${table} WHERE id = ?`, params: [pk] });
      } else {
        statements.push({ sql: `DELETE FROM ${table} WHERE id = ?`, params: [pk] });
        statements.push({
          sql: `INSERT INTO ${table} (id, ${columns.join(", ")}) VALUES (?, ${columns.map(() => "?").join(", ")})`,
          params: [pk, ...columns.map(() => randomValue())],
        });
      }
    }
    for (const statement of statements) {
      database.prepare(statement.sql).run(...statement.params);
      recordWitnesses(device, table, pk, step);
    }
    log(`${step} ${device.name} edit ${statements.map((statement) => statement.sql.split(" ")[0]).join("+")} ${table}/${pk}`);
  }

  function recordWitnesses(device: Device, table: string, pk: string, step: number): void {
    const statement = device.database.prepare(
      `SELECT tbl, pk, col, hlc, site, value FROM byob_cells
       WHERE tbl = ? AND pk = ? AND hlc = (SELECT hlc FROM byob_site WHERE id = 1)`,
    );
    statement.setReadBigInts(true);
    for (const row of statement.all(table, pk) as Record<string, SqlValue>[]) {
      witnesses.push({ device: device.name, step, cell: toCell(row), lost: false });
    }
  }

  async function runEngine(device: Device, operation: "pull" | "flush" | "sync", step: number): Promise<void> {
    try {
      const result = await device.engine[operation]();
      log(`${step} ${device.name} ${operation} ${JSON.stringify(result, (_, value) => typeof value === "bigint" ? String(value) : value)}`);
    } catch (error) {
      // A partial read of dataset.cbor or a key file makes flush refuse to write.
      const partialRead = error instanceof ByobError && error.code === "BYOB_FORMAT" && operation !== "pull";
      if (!(error instanceof SimFault) && !partialRead) throw error;
      faults += 1;
      log(`${step} ${device.name} ${operation} fault: ${error.message}`);
    }
    checkFrontier(device);
  }

  function checkFrontier(device: Device): void {
    const root = `${datasetRoot(DATASET)}/sites/`;
    const applied = new Set(readAll(device.database, "SELECT key FROM byob_applied").map((row) => String(row["key"])));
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
      const explained = [...applied].some((other) => {
        const checkpoint = parse(other);
        return other !== key && checkpoint?.kind === "ckpt" && checkpoint.site === dropped.site && checkpoint.seq >= dropped.seq;
      });
      if (!explained) throw new InvariantViolation(`${device.name} forgot applied file ${key}, which no applied checkpoint explains`);
    }
    device.applied = applied;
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

  function checkFinalState(): number {
    const root = `${datasetRoot(DATASET)}/sites/`;
    const cells: Cell[] = [];
    let segments = 0;
    for (const [key, bytes] of store.allObjects()) {
      if (!key.startsWith(root)) continue;
      const [site, folder, name] = key.slice(root.length).split("/");
      const parsed = name ? parseSegmentName(name) : undefined;
      if (!site || !parsed || parsed.kind === "snap" || folder !== parsed.kind || forged.has(key)) continue;
      try {
        cells.push(...decodeSegment(bytes, { dataset: DATASET, site, name: name! }, fullKeyring).cells);
        segments += 1;
      } catch (error) {
        if (!(error instanceof ByobError)) throw error;
        throw new InvariantViolation(`storage holds an invalid file ${key}: ${error.message}`);
      }
    }
    const winners = foldCells(cells);
    const expectedRows = projectRows(SIM_SCHEMA, winners);
    const expectedCells = [...winners.values()].map(canonicalCell).sort();

    for (const witness of witnesses) {
      if (witness.lost) continue;
      const winner = winners.get(cellKey(witness.cell));
      if (!winner || compareStamps(winner, witness.cell) < 0) {
        throw new InvariantViolation(
          `edit lost: ${witness.device} step ${witness.step} ${cellKey(witness.cell).replaceAll("\u0000", "/")}`);
      }
    }

    for (const device of devices) {
      const dirty = device.database.prepare("SELECT count(*) AS n FROM byob_dirty").get() as { n: number };
      if (dirty.n !== 0) throw new InvariantViolation(`${device.name} still has ${dirty.n} pending cells`);
      const actualCells = (readAll(device.database, "SELECT tbl, pk, col, hlc, site, value FROM byob_cells"))
        .map((row) => canonicalCell(toCell(row))).sort();
      if (actualCells.join("\n") !== expectedCells.join("\n")) {
        const extra = actualCells.filter((cell) => !expectedCells.includes(cell)).slice(0, 3);
        const missing = expectedCells.filter((cell) => !actualCells.includes(cell)).slice(0, 3);
        throw new InvariantViolation(`${device.name} byob_cells differ from the oracle (${actualCells.length} vs ${expectedCells.length} cells)\n  device has ${extra.join(" ; ")}\n  oracle has ${missing.join(" ; ")}`);
      }
      for (const [table, spec] of Object.entries(SIM_SCHEMA)) {
        const columns = [spec.pk, ...Object.keys(spec.columns)].map(quoteIdentifier).join(", ");
        const actual = readAll(device.database, `SELECT ${columns} FROM ${quoteIdentifier(table)}`)
          .map((row) => canonicalRow(Object.values(row))).sort();
        const expected = expectedRows[table] ?? [];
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
