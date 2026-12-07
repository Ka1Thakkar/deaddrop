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
 * 4. Monotonic frontiers: a device's applied-segment set never shrinks,
 *    except when it is restored from a backup.
 * 5. Nothing is left pending: `byob_dirty` is empty everywhere.
 */

import { DatabaseSync } from "node:sqlite";
import {
  ByobError,
  datasetRoot,
  decodeSegment,
  lww,
  openSync,
  parseSegmentName,
  quoteIdentifier,
  type Cell,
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
  appliedCount: bigint;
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
  const log = (line: string) => {
    trace.push(line);
    if (trace.length > 400) trace.shift();
  };

  const open = async (name: string, database: DatabaseSync): Promise<SyncEngine> =>
    openSync({
      db: nodeSqliteDriver(database),
      store: store.view(name, () => devices.find((device) => device.name === name)?.online ?? true),
      schema: SIM_SCHEMA,
      dataset: DATASET,
      random: rng,
      maxCellsPerSegment: 8,
      testHooks: hooks,
    });

  const devices: Device[] = [];
  const deviceCount = options.devices ?? rng.int(2, 5);
  for (let index = 0; index < deviceCount; index += 1) {
    const name = `d${index}`;
    const database = new DatabaseSync(":memory:");
    database.exec(TABLE_SQL);
    devices.push({
      name, database, engine: await open(name, database), online: true,
      clockOffsetMs: rng.chance(0.5) ? 0 : rng.int(-300_000, 300_000), appliedCount: 0n, backups: [],
    });
  }

  const steps = options.steps ?? 120;
  try {
    for (let step = 0; step < steps; step += 1) {
      now += rng.int(0, 400);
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
      } else if (roll < 0.92 && device.backups.length > 0) {
        const backup = rng.pick(device.backups);
        for (const witness of witnesses) {
          if (witness.device === device.name && witness.step >= backup.atStep) witness.lost = true;
        }
        device.database.close();
        device.database = restoreDatabase(backup.snapshot);
        device.engine = await open(device.name, device.database);
        device.appliedCount = 0n;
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
        if (result.pull.applied > 0 || result.flush.cells > 0) settled = false;
      }
    }
    if (!settled) throw new InvariantViolation("devices did not reach a fixpoint");
    const segments = checkFinalState();
    return { seed: options.seed, ok: true, trace, stats: { segments, faults, restores } };
  } catch (error) {
    const failure = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
    return { seed: options.seed, ok: false, failure, trace, stats: { segments: 0, faults, restores } };
  } finally {
    for (const device of devices) device.database.close();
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
      if (!(error instanceof SimFault)) throw error;
      faults += 1;
      log(`${step} ${device.name} ${operation} fault: ${error.message}`);
    }
    checkFrontier(device);
  }

  function checkFrontier(device: Device): void {
    const statement = device.database.prepare("SELECT count(*) AS n FROM byob_applied");
    statement.setReadBigInts(true);
    const count = (statement.get() as { n: bigint }).n;
    if (count < device.appliedCount) throw new InvariantViolation(`${device.name} forgot applied segments`);
    device.appliedCount = count;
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
      if (!site || folder !== "seg" || !name || !parseSegmentName(name)) continue;
      try {
        cells.push(...decodeSegment(bytes, { dataset: DATASET, site, name }).cells);
        segments += 1;
      } catch (error) {
        if (!(error instanceof ByobError)) throw error;
        throw new InvariantViolation(`storage holds an invalid segment ${key}: ${error.message}`);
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
        throw new InvariantViolation(`${device.name} byob_cells differ from the oracle (${actualCells.length} vs ${expectedCells.length} cells)`);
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
