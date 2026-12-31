import { describe, expect, it } from "vitest";
import { DeaddropError, createDataset, encodeCbor, validateTarget, type BlobStore, type Random } from "@deaddrop-sync/core";

const counter = (): Random => {
  let next = 0;
  return { bytes: (length) => Uint8Array.from({ length }, () => next++ & 0xff) };
};
function memory(): BlobStore & { objects: Map<string, Uint8Array> } {
  const objects = new Map<string, Uint8Array>();
  return {
    objects,
    async put(key, bytes) { objects.set(key, bytes.slice()); },
    async get(key) { return objects.get(key)?.slice(); },
    async list(prefix) { return [...objects.keys()].filter((key) => key.startsWith(prefix)); },
    async delete(key) { objects.delete(key); },
  };
}
const code = async (promise: Promise<unknown>) => {
  try { await promise; } catch (error) { return error instanceof DeaddropError ? error.code : `not coded: ${String(error)}`; }
  return "no error";
};

describe("validateTarget", () => {
  it("reports a working store, leaves nothing behind, and says the dataset does not exist yet", async () => {
    const store = memory();
    expect(await validateTarget({ store, random: counter(), dataset: "notes" })).toEqual({
      readAfterWrite: true, listAfterWrite: true, deleteVisible: true, dataset: { exists: false },
    });
    expect(store.objects.size).toBe(0);
  });

  it("reports an existing dataset's encryption and key ids", async () => {
    const store = memory();
    await createDataset({ store, dataset: "notes", random: counter(), passphrase: "pw", kdf: { m: 8, t: 1, p: 1 } });
    const report = await validateTarget({ store, random: counter(), dataset: "notes" });
    expect(report.dataset).toEqual({ exists: true, encrypted: true, keyIds: ["k1"] });
  });

  it("reports a store that shows writes late, rather than failing", async () => {
    const inner = memory();
    const late: BlobStore = { ...inner, get: async () => undefined, list: async () => [] };
    expect(await validateTarget({ store: late, random: counter() })).toEqual({
      readAfterWrite: false, listAfterWrite: false, deleteVisible: true,
    });
  });

  it("fails with DEADDROP_STORAGE when storage hands back different bytes", async () => {
    const inner = memory();
    const damaging: BlobStore = { ...inner, get: async (key) => (await inner.get(key))?.map((byte) => byte ^ 1) };
    expect(await code(validateTarget({ store: damaging, random: counter() }))).toBe("DEADDROP_STORAGE");
  });

  it("passes a coded storage error through, and codes an uncoded one as DEADDROP_STORAGE", async () => {
    const refusing: BlobStore = { ...memory(), put: async () => { throw new DeaddropError("DEADDROP_AUTH", "403"); } };
    expect(await code(validateTarget({ store: refusing, random: counter() }))).toBe("DEADDROP_AUTH");
    const broken: BlobStore = { ...memory(), put: async () => { throw new Error("EACCES: permission denied"); } };
    const error = await validateTarget({ store: broken, random: counter() }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(DeaddropError);
    expect((error as DeaddropError).code).toBe("DEADDROP_STORAGE");
    expect((error as DeaddropError).message).toContain("EACCES");
  });

  it("fails with DEADDROP_FORMAT_TOO_NEW for a dataset written by a newer format", async () => {
    const store = memory();
    await store.put("deaddrop/v1/notes/dataset.cbor", encodeCbor({ dataset: "notes", format: 3n }));
    expect(await code(validateTarget({ store, random: counter(), dataset: "notes" }))).toBe("DEADDROP_FORMAT_TOO_NEW");
  });
});
