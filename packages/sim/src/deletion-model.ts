/**
 * A model of how devices may forget deletions, to try the rules before the
 * engine follows them. Rows have the cells the engine gives them: existence, a
 * text that keeps what lost for review, a counter, a parent. No SQL, no files
 * on disk.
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
 * 3. REFUSE. A device ignores any cell at or below its floor: it knew them all,
 *    so one it does not hold was forgotten. Except a mark that settles a text,
 *    for a row it holds: a mark carries the time of its text, however old.
 * 4. SNAPSHOT FIRST. A new device knows nothing, so it must learn the floor. A
 *    device writes a snapshot that carries its floor, and stops publishing the
 *    deletions below it only once everyone can see that snapshot. A new
 *    device starts from the snapshot with the highest floor.
 * 5. REPLACE LATE. A site deletes files that a newer one replaces only once
 *    everyone can see the newer one. Otherwise a device may see neither, and
 *    take its sync for complete.
 * 6. NOTHING DEPENDS ON IT. A row is forgotten only whole: when it is deleted,
 *    every cell of it is at or below the floor, no text of it is up for
 *    review, nobody counted in it, and no live row names it as its parent.
 * 7. NOR WAS IT SETTLED LATELY. No text of the row was settled, as far as this
 *    device knows, since the floor. Such a text looks old, by the time of its
 *    mark, but others have yet to hear of it.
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
  readonly refuseMarks?: boolean;
  readonly refuseUnheldOnly?: boolean;
  readonly forgetCounted?: boolean;
  readonly forgetTexts?: boolean;
  readonly forgetParents?: boolean;
  readonly forgetSettled?: boolean;
}

/**
 * Columns: `-` existence (1 or 0), `t` the text, `t!<time>.<site>` the text
 * written then, which lost, or null once settled, `n+<site>` what a site
 * counted, `p` the parent row.
 */
interface Cell {
  readonly row: string;
  readonly column: string;
  readonly time: number;
  readonly site: number;
  readonly value: string | number | null;
}

type Cells = Map<string, Cell>;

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
  cells: Cells;
  pending: Cells;
  /** What this site has published: its checkpoint holds all of it. */
  own: Cells;
  applied: Set<number>;
  clock: number;
  /** When its last completed sync began. */
  syncedAt: number;
  floor: number;
  /** Floors of its snapshots, with the time each was written. */
  announced: { floor: number; at: number }[];
  /** Rows the app shows. A child stays once it is shown, whatever becomes of its parent. */
  shown: Set<string>;
  /** When a mark for each row last arrived or was made here, by this device's clock. */
  settled: Map<string, number>;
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

const id = (row: string, column: string) => `${row}|${column}`;
const isMark = (cell: Cell) => cell.column.startsWith("t!") && cell.value === null;
const lostName = (text: Cell) => `t!${text.time}.${text.site}`;
const newer = (a: Cell, b: Cell | undefined) => !b || a.time > b.time || (a.time === b.time && a.site > b.site);
const copy = (database: Database): Database => structuredClone(database);
const get = (cells: Cells, row: string, column: string) => cells.get(id(row, column));
const alive = (cells: Cells, row: string) => get(cells, row, "-")?.value === 1;
const ofRow = (cells: Cells, row: string) => [...cells.values()].filter((cell) => cell.row === row);
const counted = (cells: Cells, row: string) => ofRow(cells, row).filter((cell) => cell.column.startsWith("n+")).reduce((sum, cell) => sum + Number(cell.value), 0);

/** Fold one cell in. Of two texts, the one that loses is kept for review, unless it was settled. Returns that one. */
function fold(cells: Cells, cell: Cell): Cell | undefined {
  const key = id(cell.row, cell.column);
  const held = cells.get(key);
  const wins = newer(cell, held);
  if (wins) cells.set(key, cell);
  if (cell.column !== "t" || !held || (held.time === cell.time && held.site === cell.site)) return undefined;
  return keep(cells, wins ? held : cell);
}

function keep(cells: Cells, text: Cell): Cell | undefined {
  const lost = { ...text, column: lostName(text) };
  if (!newer(lost, cells.get(id(lost.row, lost.column)))) return undefined;
  cells.set(id(lost.row, lost.column), lost);
  return lost;
}

/** Texts of a row up for review: those that lost, and the last one if whoever deleted the row had not seen it. */
function openTexts(cells: Cells, row: string): Cell[] {
  const current = get(cells, row, "t");
  const open = ofRow(cells, row).filter((cell) => cell.column.startsWith("t!") && cell.value !== null && !(alive(cells, row) && current && cell.column === lostName(current)));
  if (current && !alive(cells, row) && !get(cells, row, lostName(current))) open.push({ ...current, column: lostName(current) });
  return open;
}

function show(cells: Cells, shown: Set<string>, rows: readonly string[]): void {
  for (const row of rows) {
    const parent = get(cells, row, "p")?.value;
    if (!alive(cells, row)) shown.delete(row);
    else if (typeof parent !== "string" || get(cells, parent, "-")) shown.add(row);
  }
}

/** What the user sees: the rows, and the texts up for review. */
function view(cells: Cells, shown: ReadonlySet<string>, rows: readonly string[]): string {
  return rows.map((row) => [
    shown.has(row) ? `${row}=${String(get(cells, row, "t")?.value)}/${counted(cells, row)}/${String(get(cells, row, "p")?.value)}` : "",
    ...openTexts(cells, row).map((cell) => `${row}?${String(cell.value)}`).sort(),
  ].filter(Boolean).join(" ")).filter(Boolean).join("; ");
}

export function runDeletionModel(seed: number, hooks: ModelHooks = {}): ModelResult {
  const rng = new Prng(seed);
  // Only some rows have a counter, or a parent: "a".
  const rows = ["a", "b", "c", "d"];
  const [counters, children] = [["b"], ["c"]];
  const wait = hooks.forgetEarly ? HORIZON : WAIT;
  let now = 1_000;
  let nextSite = 1;
  let nextFile = 1;
  let files: StoredFile[] = [];
  /** Every cell that reached storage: what a world that forgets nothing would show. */
  const truth: Cells = new Map();
  const truthShown = new Set<string>();
  let texts = 0;
  let [forgotten, expired, reviewed, refused] = [0, 0, 0, 0];

  const blank = (at: number): Database => ({
    site: nextSite++, cells: new Map(), pending: new Map(), own: new Map(), applied: new Set(), clock: 0, syncedAt: at, floor: 0, announced: [], shown: new Set(), settled: new Map(),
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

  /** A restored copy takes a new site id, and counts what it had not published under that one. */
  function restore(backup: Database): Database {
    const database = { ...copy(backup), site: nextSite++, own: new Map() };
    for (const [key, cell] of [...database.pending]) {
      if (!cell.column.startsWith("n+")) continue;
      const published = backup.own.get(key);
      database.pending.delete(key);
      if (published) database.cells.set(key, published);
      else database.cells.delete(key);
      const moved = { ...cell, column: `n+${database.site}`, site: database.site, value: Number(cell.value) - Number(published?.value ?? 0) };
      for (const cells of [database.cells, database.pending]) cells.set(id(moved.row, moved.column), moved);
    }
    return database;
  }

  function edit(device: ModelDevice): void {
    const { database } = device;
    const { cells, pending } = database;
    const row = rng.pick(rows);
    const time = Math.max(Math.floor(database.clock) + 1, now + device.skew);
    database.clock = time;
    const write = (cell: Cell) => { cells.set(id(cell.row, cell.column), cell); pending.set(id(cell.row, cell.column), cell); if (isMark(cell)) database.settled.set(cell.row, now + device.skew); };
    const set = (column: string, value: Cell["value"]) => write({ row, column, time, site: database.site, value });
    /** Just after the text it settles, under that text's site: whoever settles it writes the same. */
    const settle = (text: Cell) => write({ ...text, column: lostName(text), time: Math.floor(text.time) + 0.5, value: null });
    const count = (by: number) => set(`n+${database.site}`, Number(get(cells, row, `n+${database.site}`)?.value ?? 0) + by);
    const text = get(cells, row, "t");
    const [open] = openTexts(cells, row);
    if (open && rng.chance(0.4)) {
      // Under the text's own name, whichever cell it came from.
      write({ ...open, time: Math.floor(open.time) + 0.5, value: null });
    } else if (!database.shown.has(row)) {
      const known = get(cells, row, "-") !== undefined;
      if (text) {
        const lost = keep(cells, text);
        if (lost) pending.set(id(row, lost.column), lost);
      }
      if (counters.includes(row)) count(rng.int(0, 5) - (known ? counted(cells, row) : 0));
      if (children.includes(row)) set("p", database.shown.has("a") ? "a" : null);
      set("t", `text${texts++}`);
      set("-", 1);
    } else if (rng.chance(0.5)) {
      if (text) settle(text);
      set("-", 0);
    } else if (counters.includes(row) && rng.chance(0.5)) {
      count(rng.int(-3, 3));
    } else {
      if (text) settle(text);
      set("t", `text${texts++}`);
    }
    show(cells, database.shown, rows);
  }

  function merge(database: Database, file: StoredFile, clock: number): void {
    const { cells } = database;
    for (const cell of file.cells) {
      database.clock = Math.max(database.clock, cell.time);
      if (cell.time <= database.floor && !hooks.refuseNothing) {
        const heldRow = get(cells, cell.row, "-") !== undefined;
        if (hooks.refuseUnheldOnly ? !heldRow : !(isMark(cell) && heldRow && !hooks.refuseMarks)) {
          refused += 1;
          continue;
        }
      }
      if (isMark(cell) && newer(cell, get(cells, cell.row, cell.column))) database.settled.set(cell.row, clock);
      const lost = fold(cells, cell);
      // This site's next text replaces the lost one in its files, so publish it by name.
      if (lost?.site === database.site) database.pending.set(id(lost.row, lost.column), lost);
    }
    show(cells, database.shown, rows);
    database.applied.add(file.id);
  }

  /** Does nothing depend on this row any more? */
  function forgettable({ cells, settled }: Database, row: string, floor: number): boolean {
    if (!hooks.forgetSettled && (settled.get(row) ?? 0) > floor) return false;
    const exists = get(cells, row, "-");
    if (exists?.value !== 0 || exists.time > floor) return false;
    if (ofRow(cells, row).some((cell) => cell.time > floor)) return false;
    if (!hooks.forgetTexts && openTexts(cells, row).length > 0) return false;
    if (!hooks.forgetCounted && ofRow(cells, row).some((cell) => cell.column.startsWith("n+") && cell.value !== 0)) return false;
    return hooks.forgetParents === true || !rows.some((child) => alive(cells, child) && get(cells, child, "p")?.value === row);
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
        merge(database, start, clock); // Its floor is not set yet, so nothing is refused.
        database.floor = start.floor!;
      }
    }
    for (const file of listed) {
      if (file.floor !== undefined || database.applied.has(file.id)) continue;
      if (cutShort && rng.chance(0.5)) return;
      merge(database, file, clock);
    }

    if (database.pending.size > 0) {
      for (const [key, cell] of database.pending) {
        if (newer(cell, database.own.get(key))) database.own.set(key, cell);
        fold(truth, cell);
      }
      show(truth, truthShown, rows);
      database.applied.add(put({ site: database.site, cells: [...database.pending.values()] }).id);
      database.pending.clear();
    }
    database.syncedAt = clock;

    const floor = clock - wait;
    if (floor <= database.floor) return;
    database.floor = floor;
    // Together: a parent and its child may both go.
    for (const row of rows.filter((candidate) => forgettable(database, candidate, floor))) {
      for (const cell of ofRow(database.cells, row)) database.cells.delete(id(row, cell.column));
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
    for (const [key, cell] of database.own) if (cell.time <= safe && !database.cells.has(key)) database.own.delete(key);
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
    else if (roll < 0.05 && device.backup) device.database = restore(device.backup);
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
  const expected = view(truth, truthShown, rows);
  const stats = { forgotten, expired, reviewed, refused };
  for (const [index, { database }] of devices.entries()) {
    const actual = view(database.cells, database.shown, rows);
    if (actual !== expected) return { ...stats, failure: `device ${index} shows [${actual}], not [${expected}]` };
  }
  return stats;
}
