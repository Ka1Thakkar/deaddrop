/**
 * One side of the two-process test: edit randomly and sync through `folder`
 * until `seconds` pass, then keep syncing until the other side is done too,
 * and print a canonical dump of the table.
 *
 *   node worker.ts <folder> <db-path> <name> <seconds>
 */
import { DatabaseSync } from "node:sqlite";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomBytes, randomInt } from "node:crypto";
import { lww, openSync } from "@deaddrop-sync/core";
import { nodeSqliteDriver } from "@deaddrop-sync/driver-node-sqlite";
import { folderStore } from "@deaddrop-sync/store-folder";

const [folder, path, name, seconds] = process.argv.slice(2) as [string, string, string, string];
const database = new DatabaseSync(path);
database.exec("PRAGMA journal_mode = WAL; CREATE TABLE IF NOT EXISTS notes (id TEXT PRIMARY KEY, title TEXT, body TEXT, n INTEGER)");
const engine = await openSync({
  db: nodeSqliteDriver(database),
  store: folderStore(join(folder, "store")),
  schema: { notes: { pk: "id", columns: { title: lww(), body: lww(), n: lww() } } },
  dataset: "two-process",
  random: { bytes: (length) => new Uint8Array(randomBytes(length)) },
  // Checkpoint and compact aggressively so deletion runs on a real folder.
  checkpointEvery: 5,
  compactAfterMs: 1_000,
  clock: { now: () => Date.now() },
});

const deadline = Date.now() + Number(seconds) * 1000;
while (Date.now() < deadline) {
  const id = `k${randomInt(20)}`;
  const roll = randomInt(10);
  if (roll < 4) database.prepare("INSERT OR REPLACE INTO notes (id, title, body, n) VALUES (?, ?, ?, ?)").run(id, `${name}-${randomInt(1000)}`, "b", randomInt(100));
  else if (roll < 8) database.prepare("UPDATE notes SET n = coalesce(n, 0) + 1, body = ? WHERE id = ?").run(`${name}`, id);
  else database.prepare("DELETE FROM notes WHERE id = ?").run(id);
  if (randomInt(3) === 0) await engine.sync();
  await new Promise((resolve) => setTimeout(resolve, randomInt(20)));
}

// Settle: announce we are done, then sync until both sides are done and a
// final round changes nothing.
writeFileSync(join(folder, `${name}.done`), "");
const other = name === "a" ? "b" : "a";
let quiet = 0;
while (quiet < 3) {
  const { pull, flush } = await engine.sync();
  const idle = pull.applied === 0 && pull.unreadable === 0 && flush.cells === 0 && existsSync(join(folder, `${other}.done`));
  quiet = idle ? quiet + 1 : 0;
  await new Promise((resolve) => setTimeout(resolve, 100));
}
const rows = database.prepare("SELECT id, title, body, n FROM notes ORDER BY id").all();
console.log(JSON.stringify(rows));
