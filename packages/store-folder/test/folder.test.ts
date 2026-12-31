import { mkdtempSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { folderStore } from "@deaddrop-sync/store-folder";

const fresh = () => mkdtempSync(join(tmpdir(), "deaddrop-folder-"));

// The BlobStore contract itself is checked by @deaddrop-sync/conformance.
describe("folderStore", () => {
  it("hides its own temp files", async () => {
    const root = fresh();
    mkdirSync(join(root, "p"), { recursive: true });
    writeFileSync(join(root, "p", ".deaddrop-tmp-abc"), "partial");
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
