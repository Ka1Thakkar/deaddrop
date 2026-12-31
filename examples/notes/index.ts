/** The notes app's data, shared by every example app so that they sync one dataset. */

import { lww, type Schema, type SqlDriver, type SqlRow } from "@deaddrop-sync/core";

export const DATASET = "notes-example";

export const TABLES_SQL = `CREATE TABLE IF NOT EXISTS notes (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL DEFAULT '',
  body TEXT NOT NULL DEFAULT '',
  pinned INTEGER NOT NULL DEFAULT 0
)`;

export const SCHEMA: Schema = {
  // When two devices change a body at once, the text that loses is kept for review.
  notes: { pk: "id", columns: { title: lww(), body: lww({ preserve: true }), pinned: lww() } },
};

export interface Note {
  readonly id: string;
  readonly title: string;
  readonly body: string;
  readonly pinned: boolean;
}

export type NoteField = "title" | "body";

export async function listNotes(db: SqlDriver): Promise<Note[]> {
  const rows = await db.all("SELECT id, title, body, pinned FROM notes ORDER BY pinned DESC, title COLLATE NOCASE, id");
  return rows.map((row: SqlRow) => ({ id: String(row["id"]), title: String(row["title"]), body: String(row["body"]), pinned: row["pinned"] !== 0n }));
}

/** Also brings back a deleted note, when given its old id. */
export async function addNote(db: SqlDriver, id: string, title = "", body = ""): Promise<void> {
  await db.run("INSERT INTO notes (id, title, body) VALUES (?, ?, ?)", [id, title, body]);
}

/**
 * Save a field the user edited, but only over the text they were shown. If a
 * sync changed it in the meantime, returns false and leaves it alone: a write
 * tells deaddrop that its author had seen the value it replaces.
 */
export async function saveField(db: SqlDriver, id: string, field: NoteField, shown: string, text: string): Promise<boolean> {
  const { changes } = await db.run(`UPDATE notes SET ${field === "title" ? "title" : "body"} = ? WHERE id = ? AND ${field === "title" ? "title" : "body"} = ?`, [text, id, shown]);
  return changes > 0;
}

export async function setPinned(db: SqlDriver, id: string, pinned: boolean): Promise<void> {
  await db.run("UPDATE notes SET pinned = ? WHERE id = ?", [pinned ? 1n : 0n, id]);
}

export async function deleteNote(db: SqlDriver, id: string): Promise<void> {
  await db.run("DELETE FROM notes WHERE id = ?", [id]);
}
