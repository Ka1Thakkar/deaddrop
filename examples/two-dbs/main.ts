/**
 * Two SQLite databases converge through a plain folder.
 *
 *   node examples/two-dbs/main.ts [folder]
 *
 * With no folder argument a temporary one is used. Point it at a Dropbox or
 * iCloud folder and run it on two machines to try real dumb-storage sync.
 */
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { lww, openSync } from "@deaddrop-sync/core";
import { nodeSqliteDriver } from "@deaddrop-sync/driver-node-sqlite";
import { folderStore } from "@deaddrop-sync/store-folder";

export async function runTwoDbs(folder: string, log: (line: string) => void = console.log): Promise<boolean> {
  const schema = { notes: { pk: "id", columns: { title: lww(), body: lww(), pinned: lww() } } };
  const random = { bytes: (length: number) => new Uint8Array(randomBytes(length)) };
  const store = folderStore(folder);
  const open = async () => {
    const database = new DatabaseSync(":memory:");
    database.exec("CREATE TABLE notes (id TEXT PRIMARY KEY, title TEXT, body TEXT, pinned INTEGER NOT NULL DEFAULT 0)");
    const engine = await openSync({ db: nodeSqliteDriver(database), store, schema, dataset: "two-dbs-example", random });
    return { database, engine };
  };
  const a = await open();
  const b = await open();

  a.database.exec(`INSERT INTO notes (id, title, body) VALUES ('n1', 'Groceries', 'milk'), ('n2', 'Ideas', 'sync over a folder')`);
  await a.engine.sync();
  await b.engine.sync();

  // Concurrent offline edits: different columns of n1 both survive; the later
  // edit of n1.title wins; B deletes n2 while A edits it, and the delete wins.
  a.database.exec(`UPDATE notes SET body = 'milk, eggs' WHERE id = 'n1'`);
  a.database.exec(`UPDATE notes SET title = 'Ideas (draft)' WHERE id = 'n2'`);
  b.database.exec(`UPDATE notes SET pinned = 1 WHERE id = 'n1'`);
  b.database.exec(`UPDATE notes SET title = 'Shopping' WHERE id = 'n1'`);
  b.database.exec(`DELETE FROM notes WHERE id = 'n2'`);
  b.database.exec(`INSERT INTO notes (id, title, body) VALUES ('n3', 'From B', 'hello')`);

  for (let round = 0; round < 2; round += 1) {
    await a.engine.sync();
    await b.engine.sync();
  }

  const dump = (database: DatabaseSync) =>
    JSON.stringify(database.prepare("SELECT id, title, body, pinned FROM notes ORDER BY id").all());
  log(`A: ${dump(a.database)}`);
  log(`B: ${dump(b.database)}`);
  const equal = dump(a.database) === dump(b.database);
  log(equal ? "Converged." : "DIVERGED.");
  return equal;
}

if (import.meta.main) {
  const folder = process.argv[2] ?? mkdtempSync(join(tmpdir(), "deaddrop-two-dbs-"));
  console.log(`Syncing through ${folder}`);
  const equal = await runTwoDbs(folder);
  process.exitCode = equal ? 0 : 1;
}
