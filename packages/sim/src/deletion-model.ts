/**
 * A model of how devices may forget deletions, to try the rules before the
 * engine follows them. One register per row, no SQL, no files on disk.
 *
 * The danger: a deletion is forgotten while an older "this row exists" survives
 * somewhere, and the row comes back. It may survive on a device that was away,
 * in a restored backup, or in a file of a device that never returned.
 *
 * Time is in ticks. Storage shows a file to everyone within `DELAY`, and a
 * device's clock is off by at most `SKEW`. The rules:
 *
 * 1. EXPIRE. A device that has not completed a sync for `HORIZON` is expired. It
 *    does not merge or write. It puts its unsent edits aside for review, takes
 *    a new site id, and starts again from storage. So whatever an unexpired
 *    device wrote is in storage within `HORIZON`, and whatever is in storage
 *    is known to all unexpired devices within another one.
 * 2. WAIT. Deletions stamped up to `now - WAIT` may be forgotten: that is the
 *    device's floor. It rises only after a completed sync.
 * 3. REFUSE. A device ignores a cell at or below its floor for a row it does not
 *    hold: it knew every such row, so this one was deleted and forgotten.
 * 4. SNAPSHOT FIRST. A new device knows nothing, so it must learn the floor. A
 *    device writes a snapshot that carries its floor, and stops publishing the
 *    deletions below it only once everyone can see that snapshot. A new
 *    device starts from the snapshot with the highest floor.
 * 5. REPLACE LATE. A site deletes files that a newer one replaces only once
 *    everyone can see the newer one. Otherwise a device may see neither, and
 *    take its sync for complete.
 */

import { Prng } from "./prng.ts";

const DELAY = 3;
const SKEW = 2;
const MARGIN = DELAY + 2 * SKEW;
const HORIZON = 30;
const WAIT = 2 * (HORIZON + MARGIN) + MARGIN;

/** Leave out one rule, to show that the model notices. */
export interface ModelHooks {
  readonly neverExpire?: boolean;
  readonly forgetEarly?: boolean;
  readonly refuseNothing?: boolean;
  readonly skipSnapshot?: boolean;
  readonly replaceAtOnce?: boolean;
}

interface Cell {
  readonly row: string;
  readonly time: number;
  readonly site: number;
  readonly alive: boolean;
}

interface StoredFile {
  readonly id: number;
  readonly site: number;
  readonly cells: readonly Cell[];
  readonly writtenAt: number;
  readonly checkpoint?: boolean;
  /** Set for snapshots only. */
  readonly floor?: number;
}

interface Database {
  site: number;
  cells: Map<string, Cell>;
  pending: Map<string, Cell>;
  /** What this site has published: its checkpoint holds all of it. */
  own: Map<string, Cell>;
  applied: Set<number>;
  clock: number;
  /** When its last completed sync began. */
  syncedAt: number;
  floor: number;
  /** Floors of its snapshots, with the time each was written. */
  announced: { floor: number; at: number }[];
}

interface ModelDevice {
  database: Database;
  readonly skew: number;
  away: boolean;
  backup?: Database;
}

export interface ModelResult {
  readonly failure?: string;
  /** How much of the interesting behaviour the run reached. */
  readonly forgotten: number;
  readonly expired: number;
  readonly reviewed: number;
  readonly refused: number;
}

const newer = (a: Cell, b: Cell | undefined) => !b || a.time > b.time || (a.time === b.time && a.site > b.site);
const copy = (database: Database): Database => structuredClone(database);

export function runDeletionModel(seed: number, hooks: ModelHooks = {}): ModelResult {
  const rng = new Prng(seed);
  const rows = ["a", "b", "c"];
  const wait = hooks.forgetEarly ? HORIZON : WAIT;
  let now = 1_000;
  let nextSite = 1;
  let nextFile = 1;
  let files: StoredFile[] = [];
  /** Every cell that reached storage: what a world that forgets nothing would show. */
  const truth = new Map<string, Cell>();
  let [forgotten, expired, reviewed, refused] = [0, 0, 0, 0];

  const blank = (at: number): Database => ({
    site: nextSite++, cells: new Map(), pending: new Map(), own: new Map(), applied: new Set(), clock: 0, syncedAt: at, floor: 0, announced: [],
  });
  const devices: ModelDevice[] = [];
  const join = () => {
    const skew = rng.int(-SKEW, SKEW);
    const device: ModelDevice = { database: blank(now + skew), skew, away: false };
    devices.push(device);
    return device;
  };

  const visible = (site: number) => files.filter((file) => file.site === site || now - file.writtenAt >= DELAY || rng.chance(0.5));
  const put = (file: Omit<StoredFile, "id" | "writtenAt">) => {
    const stored = { ...file, id: nextFile++, writtenAt: now };
    files.push(stored);
    return stored;
  };

  function edit(device: ModelDevice): void {
    const { database } = device;
    const row = rng.pick(rows);
    database.clock = Math.max(database.clock + 1, now + device.skew);
    const held = database.cells.get(row);
    const cell: Cell = { row, time: database.clock, site: database.site, alive: !held?.alive || rng.chance(0.3) };
    database.cells.set(row, cell);
    database.pending.set(row, cell);
  }

  function merge(database: Database, file: StoredFile): void {
    for (const cell of file.cells) {
      database.clock = Math.max(database.clock, cell.time);
      const held = database.cells.get(cell.row);
      if (!held && cell.time <= database.floor && !hooks.refuseNothing) {
        refused += 1;
        continue;
      }
      if (newer(cell, held)) database.cells.set(cell.row, cell);
    }
    database.applied.add(file.id);
  }

  function sync(device: ModelDevice, cutShort: boolean): void {
    const clock = now + device.skew;
    const listed = visible(device.database.site);
    if (clock - device.database.syncedAt > HORIZON && !hooks.neverExpire) {
      expired += 1;
      reviewed += device.database.pending.size;
      device.database = blank(clock);
    }
    const { database } = device;
    if (database.applied.size === 0 && !hooks.skipSnapshot) {
      const [start] = listed.filter((file) => file.floor !== undefined).sort((a, b) => b.floor! - a.floor! || b.id - a.id);
      if (start) {
        merge(database, start);
        database.floor = start.floor!;
      }
    }
    for (const file of listed) {
      if (file.floor !== undefined || database.applied.has(file.id)) continue;
      if (cutShort && rng.chance(0.5)) return;
      merge(database, file);
    }

    if (database.pending.size > 0) {
      for (const [row, cell] of database.pending) {
        database.own.set(row, cell);
        if (newer(cell, truth.get(row))) truth.set(row, cell);
      }
      database.applied.add(put({ site: database.site, cells: [...database.pending.values()] }).id);
      database.pending.clear();
    }
    database.syncedAt = clock;

    const floor = clock - wait;
    if (floor <= database.floor) return;
    database.floor = floor;
    for (const [row, cell] of database.cells) {
      if (cell.alive || cell.time > floor) continue;
      database.cells.delete(row);
      forgotten += 1;
    }
    if (rng.chance(0.5)) {
      put({ site: database.site, cells: [...database.cells.values()], floor });
      database.announced.push({ floor, at: clock });
    }
    if (rng.chance(0.5)) checkpoint(database, clock);
  }

  /** Replace this site's files by one that leaves out the rows everybody may forget. */
  function checkpoint(database: Database, clock: number): void {
    const announced = database.announced.filter(({ at }) => clock - at >= MARGIN).map(({ floor }) => floor);
    const safe = hooks.skipSnapshot ? database.floor : Math.max(0, ...announced);
    for (const [row, cell] of database.own) if (cell.time <= safe && !database.cells.has(row)) database.own.delete(row);
    database.applied.add(put({ site: database.site, cells: [...database.own.values()], checkpoint: true }).id);
    const mine = files.filter((file) => file.site === database.site && (hooks.replaceAtOnce || now - file.writtenAt >= DELAY));
    const newestCheckpoint = mine.filter((file) => file.checkpoint).at(-1)?.id ?? 0;
    const newestSnapshot = mine.filter((file) => file.floor !== undefined).at(-1)?.id ?? 0;
    files = files.filter((file) => file.site !== database.site || file.id >= (file.floor === undefined ? newestCheckpoint : newestSnapshot));
  }

  for (let index = 0; index < 3; index += 1) join();
  for (let step = 0; step < 400; step += 1) {
    now += rng.int(0, 2);
    if (devices.length < 6 && rng.chance(0.01)) join();
    const device = rng.pick(devices);
    const roll = rng.float();
    if (roll < 0.02) device.away = !device.away;
    else if (roll < 0.04) device.backup = copy(device.database);
    else if (roll < 0.05 && device.backup) device.database = { ...copy(device.backup), site: nextSite++, own: new Map() };
    else if (roll < 0.3) edit(device);
    else if (!device.away) sync(device, rng.chance(0.1));
  }

  // Everyone returns, a new device joins, and all sync until nothing moves.
  for (const device of devices) device.away = false;
  join();
  for (let round = 0; round < 8; round += 1) {
    now += DELAY;
    for (const device of devices) sync(device, false);
  }
  const shown = (cells: ReadonlyMap<string, Cell>) =>
    [...cells.values()].filter((cell) => cell.alive).map((cell) => `${cell.row}@${cell.time}.${cell.site}`).sort().join(" ");
  const expected = shown(truth);
  const stats = { forgotten, expired, reviewed, refused };
  for (const [index, { database }] of devices.entries()) {
    const actual = shown(database.cells);
    if (actual !== expected) return { ...stats, failure: `device ${index} shows [${actual}], not [${expected}]` };
  }
  return stats;
}
