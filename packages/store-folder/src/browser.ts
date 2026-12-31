import { DeaddropError, type BlobStore } from "@deaddrop-sync/core";
import { isTemporary, pathParts } from "./keys.ts";

/** The parts of the browser's `FileSystemDirectoryHandle` the store uses. */
export interface DirectoryHandle {
  entries(): AsyncIterable<[string, { readonly kind: "file" | "directory" }]>;
  getDirectoryHandle(name: string, options?: { create?: boolean }): Promise<DirectoryHandle>;
  getFileHandle(name: string, options?: { create?: boolean }): Promise<FileHandle>;
  removeEntry(name: string): Promise<void>;
}

export interface FileHandle {
  getFile(): Promise<{ readonly size: number; arrayBuffer(): Promise<ArrayBuffer> }>;
  createWritable(): Promise<{ write(data: Uint8Array<ArrayBuffer>): Promise<void>; close(): Promise<void>; abort(): Promise<void> }>;
}

/**
 * `BlobStore` over a folder the user picked with `showDirectoryPicker()`, or
 * one in the browser's private file system. It writes the same files as
 * `folderStore`, so a web app and a desktop app can share one folder.
 *
 * The app picks the folder, keeps its handle, and asks for "readwrite"
 * permission from a click. Without that permission every call fails with
 * `DEADDROP_AUTH`.
 */
export function browserFolderStore(root: DirectoryHandle): BlobStore {
  /**
   * `undefined` when the entry is not there. But a picked folder that is gone
   * as a whole, such as an unplugged drive, is a failure: reported as missing
   * entries, it would look as if every file had vanished.
   */
  async function unlessMissing<T>(pending: Promise<T>): Promise<T | undefined> {
    try {
      return await pending;
    } catch (error) {
      if (!isMissing(error)) throw error;
      for await (const entry of root.entries()) { void entry; break; }
      return undefined;
    }
  }

  /** The folder at `parts`, or `undefined` if there is none. */
  async function find(parts: readonly string[]): Promise<DirectoryHandle | undefined> {
    let directory = root;
    for (const part of parts) {
      const next = await unlessMissing(directory.getDirectoryHandle(part));
      if (!next) return undefined;
      directory = next;
    }
    return directory;
  }

  async function collect(directory: DirectoryHandle, path: string, keys: string[]): Promise<void> {
    for await (const [name, { kind }] of directory.entries()) {
      if (kind === "file") {
        if (!isTemporary(name)) keys.push(`${path}/${name}`);
        continue;
      }
      const child = await unlessMissing(directory.getDirectoryHandle(name));
      if (child) await unlessMissing(collect(child, `${path}/${name}`, keys));
    }
  }

  return {
    async put(key, bytes) {
      const parts = pathParts(key);
      await coded(async () => {
        let directory = root;
        for (const part of parts.slice(0, -1)) directory = await directory.getDirectoryHandle(part, { create: true });
        const file = await directory.getFileHandle(parts.at(-1)!, { create: true });
        const writable = await file.createWritable();
        try {
          // A copy, because browsers refuse memory shared between threads.
          await writable.write(new Uint8Array(bytes));
          // The browser replaces the file's content only here.
          await writable.close();
        } catch (error) {
          await writable.abort().catch(() => undefined);
          throw error;
        }
      });
    },
    async get(key) {
      const parts = pathParts(key);
      return coded(async () => {
        const directory = await find(parts.slice(0, -1));
        const handle = directory && await unlessMissing(directory.getFileHandle(parts.at(-1)!));
        const file = handle && await unlessMissing(handle.getFile());
        // The browser creates a file empty and fills it when the write closes.
        // A tab closed in between leaves it empty: it was never written.
        if (!file || file.size === 0) return undefined;
        const buffer = await unlessMissing(file.arrayBuffer());
        return buffer && new Uint8Array(buffer);
      });
    },
    async list(prefix) {
      const parts = pathParts(prefix.replace(/\/+$/, ""));
      return coded(async () => {
        const keys: string[] = [];
        const directory = await find(parts);
        if (directory) await unlessMissing(collect(directory, parts.join("/"), keys));
        return keys;
      });
    },
    async delete(key) {
      const parts = pathParts(key);
      await coded(async () => {
        const directory = await find(parts.slice(0, -1));
        if (directory) await unlessMissing(directory.removeEntry(parts.at(-1)!));
      });
    },
  };
}

function nameOf(error: unknown): string {
  return typeof error === "object" && error !== null ? String((error as { name?: unknown }).name) : "";
}

/** The entry is not there, or a file stands where a folder should. */
function isMissing(error: unknown): boolean {
  return nameOf(error) === "NotFoundError" || nameOf(error) === "TypeMismatchError";
}

/** Worth retrying: the folder is away, or another program holds or changed the file. */
const PASSING = ["NotFoundError", "NotReadableError", "NoModificationAllowedError", "InvalidStateError", "AbortError"];

async function coded<T>(action: () => Promise<T>): Promise<T> {
  try {
    return await action();
  } catch (error) {
    const name = nameOf(error);
    const code = name === "NotAllowedError" || name === "SecurityError" ? "DEADDROP_AUTH" : PASSING.includes(name) ? "DEADDROP_UNREACHABLE" : "DEADDROP_STORAGE";
    throw new DeaddropError(code, `The folder could not be used: ${error instanceof Error ? error.message : String(error)}`);
  }
}
