/**
 * The browser's directory handles over a real directory, following the File
 * System standard: a new file appears empty at once, its content is replaced
 * only on close, and failures are `DOMException`s told apart by name.
 */

import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { DirectoryHandle, FileHandle } from "../src/browser.ts";

export interface Faults {
  /** Fail the next close with this error name. */
  close?: string;
  /** Fail every call with this error name. */
  every?: string;
}

const fail = (name: string): never => { throw new DOMException(`fake ${name}`, name); };

function existing(path: string, kind: "file" | "directory"): void {
  if (!existsSync(path)) fail("NotFoundError");
  if (statSync(path).isDirectory() !== (kind === "directory")) fail("TypeMismatchError");
}

function fileHandle(path: string, faults: Faults): FileHandle {
  return {
    async getFile() {
      existing(path, "file");
      return {
        size: statSync(path).size,
        async arrayBuffer() {
          existing(path, "file");
          return new Uint8Array(readFileSync(path)).buffer;
        },
      };
    },
    async createWritable() {
      existing(path, "file");
      const swap = `${path}.crswap`;
      writeFileSync(swap, "");
      return {
        async write(data) { writeFileSync(swap, data); },
        async close() {
          const name = faults.close;
          delete faults.close;
          if (name) fail(name);
          renameSync(swap, path);
        },
        async abort() { rmSync(swap, { force: true }); },
      };
    },
  };
}

export function directoryHandle(path: string, faults: Faults = {}): DirectoryHandle {
  const check = () => {
    if (faults.every) fail(faults.every);
    existing(path, "directory");
  };
  return {
    async *entries() {
      check();
      for (const entry of readdirSync(path, { withFileTypes: true })) {
        yield [entry.name, { kind: entry.isDirectory() ? "directory" as const : "file" as const }];
      }
    },
    async getDirectoryHandle(name, options) {
      check();
      const child = join(path, name);
      if (options?.create && !existsSync(child)) mkdirSync(child);
      existing(child, "directory");
      return directoryHandle(child, faults);
    },
    async getFileHandle(name, options) {
      check();
      const child = join(path, name);
      if (options?.create && !existsSync(child)) writeFileSync(child, "");
      existing(child, "file");
      return fileHandle(child, faults);
    },
    async removeEntry(name) {
      check();
      if (!existsSync(join(path, name))) fail("NotFoundError");
      rmSync(join(path, name));
    },
  };
}
