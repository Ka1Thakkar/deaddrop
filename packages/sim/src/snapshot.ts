/**
 * Logical backup and restore of an in-memory node:sqlite database, used to
 * simulate a device restored from an old backup (or a cloned database file).
 */

import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { quoteIdentifier } from "@deaddrop-sync/core";

export interface DatabaseSnapshot {
  readonly tables: readonly { readonly name: string; readonly sql: string; readonly rows: readonly Record<string, SQLInputValue>[] }[];
  readonly others: readonly string[];
}

export function snapshotDatabase(database: DatabaseSync): DatabaseSnapshot {
  const objects = database.prepare(
    "SELECT type, name, sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%' ORDER BY rowid",
  ).all() as { type: string; name: string; sql: string }[];
  const tables = objects.filter((object) => object.type === "table").map((object) => {
    const statement = database.prepare(`SELECT * FROM ${quoteIdentifier(object.name)}`);
    statement.setReadBigInts(true);
    return { name: object.name, sql: object.sql, rows: statement.all() as Record<string, SQLInputValue>[] };
  });
  const others = objects.filter((object) => object.type !== "table").map((object) => object.sql);
  return { tables, others };
}

export function restoreDatabase(snapshot: DatabaseSnapshot): DatabaseSync {
  const database = new DatabaseSync(":memory:");
  for (const table of snapshot.tables) {
    database.exec(table.sql);
    for (const row of table.rows) {
      const columns = Object.keys(row);
      database.prepare(
        `INSERT INTO ${quoteIdentifier(table.name)} (${columns.map(quoteIdentifier).join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`,
      ).run(...columns.map((column) => row[column]!));
    }
  }
  // Indexes and triggers last, so restoring rows fires no capture triggers.
  for (const sql of snapshot.others) database.exec(sql);
  return database;
}
