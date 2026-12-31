import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { describeBlobStore } from "@deaddrop-sync/conformance";
import { lww, openSync, type BlobStore } from "@deaddrop-sync/core";
import { nodeSqliteDriver } from "@deaddrop-sync/driver-node-sqlite";
import { folderStore } from "@deaddrop-sync/store-folder";
import { browserFolderStore, type DirectoryHandle } from "@deaddrop-sync/store-folder/browser";
import { directoryHandle, type Faults } from "./fake-handles.ts";

const fresh = () => mkdtempSync(join(tmpdir(), "deaddrop-browser-folder-"));
const bytes = new Uint8Array([1, 2, 3]);

describeBlobStore("browser folder", () => {
  const root = fresh();
  return { store: browserFolderStore(directoryHandle(root)), cleanup: async () => rmSync(root, { recursive: true, force: true }) };
});

describe("browserFolderStore", () => {
  it("rejects keys that could escape the folder", async () => {
    const store = browserFolderStore(directoryHandle(fresh()));
    for (const key of ["../x", "a/../../x", "a//b", "/abs", "a/./b"]) {
      await expect(store.put(key, bytes)).rejects.toThrow(/invalid storage key/);
    }
  });

  it("treats a file left empty by an interrupted write as not written, and writes it again", async () => {
    const faults: Faults = { close: "AbortError" };
    const root = fresh();
    const store = browserFolderStore(directoryHandle(root, faults));
    await expect(store.put("p/a.seg", bytes)).rejects.toMatchObject({ code: "DEADDROP_UNREACHABLE" });
    expect(readdirSync(join(root, "p"))).toEqual(["a.seg"]);
    expect(await store.get("p/a.seg")).toBeUndefined();
    await store.put("p/a.seg", bytes);
    expect(await store.get("p/a.seg")).toEqual(bytes);
  });

  it("keeps the old content when replacing it fails", async () => {
    const faults: Faults = {};
    const store = browserFolderStore(directoryHandle(fresh(), faults));
    await store.put("p/a.seg", bytes);
    faults.close = "QuotaExceededError";
    await expect(store.put("p/a.seg", new Uint8Array([9]))).rejects.toMatchObject({ code: "DEADDROP_STORAGE" });
    expect(await store.get("p/a.seg")).toEqual(bytes);
  });

  it("hides files that are still being written, by a browser or by the Node store", async () => {
    const root = fresh();
    mkdirSync(join(root, "p"));
    for (const name of ["real", "real.crswap", ".deaddrop-tmp-abc"]) writeFileSync(join(root, "p", name), "x");
    expect(await browserFolderStore(directoryHandle(root)).list("p/")).toEqual(["p/real"]);
    expect(await folderStore(root).list("p/")).toEqual(["p/real"]);
  });

  it("fails with DEADDROP_AUTH when the user has not granted access", async () => {
    const store = browserFolderStore(directoryHandle(fresh(), { every: "NotAllowedError" }));
    for (const call of [store.put("p/a", bytes), store.get("p/a"), store.list("p/"), store.delete("p/a")]) {
      await expect(call).rejects.toMatchObject({ code: "DEADDROP_AUTH" });
    }
  });

  it("fails when the whole folder is gone, rather than reporting it empty", async () => {
    const root = fresh();
    const store = browserFolderStore(directoryHandle(root));
    await store.put("p/a", bytes);
    rmSync(root, { recursive: true });
    for (const call of [store.put("p/a", bytes), store.get("p/a"), store.list("p/"), store.delete("p/a")]) {
      await expect(call).rejects.toMatchObject({ code: "DEADDROP_UNREACHABLE" });
    }
  });

  it("fails when the folder goes away in the middle of a listing", async () => {
    const root = fresh();
    const store = browserFolderStore(directoryHandle(root));
    await store.put("p/a.seg", bytes);
    await store.put("p/b/c.seg", bytes);
    const whole = directoryHandle(root);
    const vanishing: DirectoryHandle = {
      ...whole,
      async getDirectoryHandle(name, options) {
        const directory = await whole.getDirectoryHandle(name, options);
        return {
          ...directory,
          async *entries() {
            for await (const entry of directory.entries()) {
              yield entry;
              rmSync(root, { recursive: true, force: true });
            }
          },
        };
      },
    };
    await expect(browserFolderStore(vanishing).list("p/")).rejects.toMatchObject({ code: "DEADDROP_UNREACHABLE" });
  });

  it("syncs a web app and a Node app through one folder", async () => {
    const root = fresh();
    const open = async (store: BlobStore) => {
      const database = new DatabaseSync(":memory:");
      database.exec("CREATE TABLE books (id TEXT PRIMARY KEY, title)");
      const engine = await openSync({
        db: nodeSqliteDriver(database), store, dataset: "shared", random: { bytes: (length) => crypto.getRandomValues(new Uint8Array(length)) },
        schema: { books: { pk: "id", columns: { title: lww() } } },
      });
      return { database, engine };
    };
    const web = await open(browserFolderStore(directoryHandle(root)));
    const desktop = await open(folderStore(root));
    web.database.exec("INSERT INTO books VALUES ('w', 'from the web')");
    desktop.database.exec("INSERT INTO books VALUES ('d', 'from the desktop')");
    for (const device of [web, desktop, web]) await device.engine.sync();
    for (const { database } of [web, desktop]) {
      expect(database.prepare("SELECT id FROM books ORDER BY id").all().map((row) => row["id"])).toEqual(["d", "w"]);
    }
  });
});
