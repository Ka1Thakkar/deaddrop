import { mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join, relative, sep } from "node:path";
import { randomBytes } from "node:crypto";
import type { BlobStore } from "@byob-sync/core";

const TEMP_PREFIX = ".byob-tmp-";

/**
 * `BlobStore` over a plain directory: a local folder, or one that Dropbox,
 * iCloud Drive or Syncthing copies between machines. Writes go to a temp file
 * that is renamed into place, so local readers never see a partial file. Sync
 * clients may still deliver partial or late files to other machines; readers
 * verify every segment anyway.
 */
export function folderStore(root: string): BlobStore {
  const pathOf = (key: string) => {
    if (key.split("/").some((part) => part === "" || part === "." || part === "..")) {
      throw new Error(`byob-sync: invalid storage key ${JSON.stringify(key)}`);
    }
    return join(root, ...key.split("/"));
  };
  return {
    async put(key, bytes) {
      const path = pathOf(key);
      await mkdir(dirname(path), { recursive: true });
      const temp = join(dirname(path), `${TEMP_PREFIX}${randomBytes(8).toString("hex")}`);
      await writeFile(temp, bytes);
      await rename(temp, path);
    },
    async get(key) {
      try {
        return new Uint8Array(await readFile(pathOf(key)));
      } catch (error) {
        if (isMissing(error)) return undefined;
        throw error;
      }
    },
    async list(prefix) {
      const base = pathOf(prefix.replace(/\/+$/, ""));
      let entries;
      try {
        entries = await readdir(base, { recursive: true, withFileTypes: true });
      } catch (error) {
        if (isMissing(error)) return [];
        throw error;
      }
      return entries
        .filter((entry) => entry.isFile() && !entry.name.startsWith(TEMP_PREFIX))
        .map((entry) => relative(root, join(entry.parentPath, entry.name)).split(sep).join("/"));
    },
    async delete(key) {
      await rm(pathOf(key), { force: true });
    },
  };
}

function isMissing(error: unknown): boolean {
  return typeof error === "object" && error !== null && ((error as { code?: string }).code === "ENOENT" ||
    (error as { code?: string }).code === "ENOTDIR");
}
