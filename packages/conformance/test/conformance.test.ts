import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describeBlobStore, memoryStore } from "@deaddrop-sync/conformance";
import { folderStore } from "@deaddrop-sync/store-folder";

describeBlobStore("memory", () => ({ store: memoryStore() }));

describeBlobStore("folder", async () => {
  const root = await mkdtemp(join(tmpdir(), "deaddrop-conformance-"));
  return { store: folderStore(root), cleanup: () => rm(root, { recursive: true, force: true }) };
});
