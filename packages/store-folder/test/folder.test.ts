import { mkdtempSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { folderStore } from "@byob-sync/store-folder";

const fresh = () => mkdtempSync(join(tmpdir(), "byob-folder-"));

describe("folderStore", () => {
  it("puts, gets, lists recursively and deletes", async () => {
    const store = folderStore(fresh());
    await store.put("byob/v1/ds/sites/s1/seg/a.seg", new Uint8Array([1, 2]));
    await store.put("byob/v1/ds/sites/s2/seg/b.seg", new Uint8Array([3]));
    expect(await store.get("byob/v1/ds/sites/s1/seg/a.seg")).toEqual(new Uint8Array([1, 2]));
    expect((await store.list("byob/v1/ds/sites/")).sort()).toEqual(["byob/v1/ds/sites/s1/seg/a.seg", "byob/v1/ds/sites/s2/seg/b.seg"]);
    await store.delete("byob/v1/ds/sites/s1/seg/a.seg");
    expect(await store.get("byob/v1/ds/sites/s1/seg/a.seg")).toBeUndefined();
    await store.delete("byob/v1/ds/sites/s1/seg/a.seg");
  });

  it("returns nothing for missing keys and prefixes", async () => {
    const store = folderStore(fresh());
    expect(await store.get("nope/x")).toBeUndefined();
    expect(await store.list("nope/")).toEqual([]);
  });

  it("hides its own temp files", async () => {
    const root = fresh();
    mkdirSync(join(root, "p"), { recursive: true });
    writeFileSync(join(root, "p", ".byob-tmp-abc"), "partial");
    writeFileSync(join(root, "p", "real"), "x");
    expect(await folderStore(root).list("p/")).toEqual(["p/real"]);
  });

  it("rejects keys that could escape the folder", async () => {
    const store = folderStore(fresh());
    for (const key of ["../x", "a/../../x", "a//b", "/abs", "a/./b"]) {
      await expect(store.put(key, new Uint8Array())).rejects.toThrow(/invalid storage key/);
    }
  });
});
