/** What the page and the worker that owns the database say to each other. */

import type { Conflict } from "@deaddrop-sync/core";
import type { Note, NoteField } from "@deaddrop-sync/example-notes";

export interface View {
  readonly notes: readonly Note[];
  readonly conflicts: readonly Conflict[];
}

export interface Calls {
  open(device: string): void;
  /** Start syncing through a folder. */
  connect(folder: FileSystemDirectoryHandle): void;
  view(): View;
  add(): string;
  /** False if a sync changed the field after it was shown. */
  save(id: string, field: NoteField, shown: string, text: string): boolean;
  pin(id: string, pinned: boolean): void;
  remove(id: string): void;
  /** Bring back a note that another device deleted. */
  restore(id: string, title: string, body: string): void;
  /** Write a kept version back to its note, or drop it. */
  settle(conflict: Conflict, use: boolean): void;
  syncNow(): void;
}

export type Status =
  | { readonly kind: "syncing" }
  | { readonly kind: "synced"; readonly at: number }
  | { readonly kind: "failed"; readonly code: string; readonly message: string; readonly retryInMs: number };

export type Call = { [K in keyof Calls]: { readonly id: number; readonly method: K; readonly args: Parameters<Calls[K]> } }[keyof Calls];

export type Message =
  | { readonly type: "result"; readonly id: number; readonly value: unknown }
  | { readonly type: "error"; readonly id: number; readonly message: string }
  | { readonly type: "status"; readonly status: Status }
  /** A sync may have changed what the page shows. */
  | { readonly type: "changed" };
