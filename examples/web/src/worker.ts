/**
 * Owns the database and the sync engine. SQLite's files live in the browser's
 * private file system, whose fast interface exists only in workers.
 */

import * as SQLite from "wa-sqlite";
import SQLiteModule from "wa-sqlite/dist/wa-sqlite.mjs";
import wasmUrl from "wa-sqlite/dist/wa-sqlite.wasm?url";
import { OPFSCoopSyncVFS } from "wa-sqlite/src/examples/OPFSCoopSyncVFS.js";
import { DeaddropError, openSync, startSyncLoop, type SqlDriver, type SyncEngine, type SyncLoop } from "@deaddrop-sync/core";
import { shareConnection } from "@deaddrop-sync/driver-wa-sqlite";
import { DATASET, SCHEMA, TABLES_SQL, addNote, deleteNote, listNotes, saveField, setPinned } from "@deaddrop-sync/example-notes";
import { browserFolderStore } from "@deaddrop-sync/store-folder/browser";
import type { Call, Calls, Message } from "./protocol.ts";

const post = (message: Message) => self.postMessage(message);
const random = { bytes: (length: number) => crypto.getRandomValues(new Uint8Array(length)) };

let connect: (() => SqlDriver) | undefined;
let app: SqlDriver | undefined;
let engine: SyncEngine | undefined;
let loop: SyncLoop | undefined;

const db = () => {
  if (!app) throw new Error("The database is not open");
  return app;
};

/** One tab at a time: two engines on one database would write as the same device. */
function lockDevice(name: string): Promise<boolean> {
  return new Promise((resolve) => {
    // Wait a little: after a reload, the page before may not have let go yet.
    navigator.locks.request(name, { signal: AbortSignal.timeout(3_000) }, () => {
      resolve(true);
      // Held until this worker ends.
      return new Promise(() => undefined);
    }).catch(() => resolve(false));
  });
}

let pending: ReturnType<typeof setTimeout> | undefined;

/** Sync soon. Typing saves often, and each sync writes a file, so gather a second of edits. */
function edited(): void {
  pending ??= setTimeout(() => {
    pending = undefined;
    loop?.syncNow();
  }, 1_000);
}

const calls: { [K in keyof Calls]: (...args: Parameters<Calls[K]>) => Promise<ReturnType<Calls[K]>> } = {
  async open(device) {
    const name = `notes-${device}.db`;
    if (!(await lockDevice(name))) throw new Error("Notes is already open in another tab.");
    const module = await SQLiteModule({ locateFile: () => wasmUrl });
    const sqlite3 = SQLite.Factory(module);
    sqlite3.vfs_register(await OPFSCoopSyncVFS.create("opfs", module), true);
    connect = shareConnection(sqlite3, module, await sqlite3.open_v2(name));
    app = connect();
    await app.exec(TABLES_SQL);
  },
  async connect(folder) {
    if (!connect) throw new Error("The database is not open");
    await loop?.stop();
    // Notes written before a folder was chosen are picked up here.
    engine = await openSync({ db: connect(), store: browserFolderStore(folder), schema: SCHEMA, dataset: DATASET, random });
    const running = engine;
    loop = startSyncLoop({
      engine: {
        sync() {
          post({ type: "status", status: { kind: "syncing" } });
          return running.sync();
        },
      },
      random,
      intervalMs: 5_000,
      timer: { set: (ms, fn) => { const id = setTimeout(fn, ms); return () => clearTimeout(id); } },
      onSync: ({ pull }) => {
        post({ type: "status", status: { kind: "synced", at: Date.now() } });
        if (pull.applied > 0) post({ type: "changed" });
      },
      onError: (error, retryInMs) => post({
        type: "status",
        status: { kind: "failed", code: error instanceof DeaddropError ? error.code : "", message: error instanceof Error ? error.message : String(error), retryInMs },
      }),
    });
  },
  async view() {
    return { notes: await listNotes(db()), conflicts: (await engine?.conflicts()) ?? [] };
  },
  async add() {
    const id = crypto.randomUUID();
    await addNote(db(), id);
    edited();
    return id;
  },
  async save(id, field, shown, text) {
    const saved = await saveField(db(), id, field, shown, text);
    if (saved) edited();
    return saved;
  },
  async pin(id, pinned) {
    await setPinned(db(), id, pinned);
    edited();
  },
  async remove(id) {
    await deleteNote(db(), id);
    edited();
  },
  async restore(id, title, body) {
    await addNote(db(), id, title, body);
    edited();
  },
  async settle(conflict, use) {
    if (use) {
      const { changes } = await db().run("UPDATE notes SET body = ? WHERE id = ?", [conflict.value, conflict.pk]);
      // The note was deleted on another device: bring it back.
      if (changes === 0) await db().run("INSERT INTO notes (id, title, body) VALUES (?, 'Restored note', ?)", [conflict.pk, conflict.value]);
    }
    await engine?.resolveConflict(conflict);
    edited();
  },
  async syncNow() {
    loop?.syncNow();
  },
};

self.addEventListener("message", ({ data }: MessageEvent<Call>) => {
  const handler = calls[data.method] as (...args: unknown[]) => Promise<unknown>;
  handler(...data.args).then(
    (value) => post({ type: "result", id: data.id, value }),
    (error: unknown) => post({ type: "error", id: data.id, message: error instanceof Error ? error.message : String(error) }),
  );
});
