import { describe, expect, it } from "vitest";
import fc from "fast-check";
import {
  DeaddropError, changePassphrase, checkKeyring, createDataset, decodeCbor, encodeCbor, formatRecoveryCode, inspectDataset,
  parseRecoveryCode, rotateKey, toHex, unlockWithPassphrase, unlockWithRecoveryCode, type BlobStore, type Random,
} from "@deaddrop-sync/core";

const kdf = { m: 8, t: 1, p: 1 };

function memoryStore(): BlobStore & { files: Map<string, Uint8Array> } {
  const files = new Map<string, Uint8Array>();
  return {
    files,
    async put(key, bytes) { files.set(key, bytes); },
    async get(key) { return files.get(key); },
    async list(prefix) { return [...files.keys()].filter((key) => key.startsWith(prefix)); },
    async delete(key) { files.delete(key); },
  };
}
function seeded(seed: number): Random {
  let state = seed >>> 0;
  return { bytes: (length) => Uint8Array.from({ length }, () => (state = (state * 1103515245 + 12345) >>> 0) >>> 24) };
}
async function code(promise: Promise<unknown>): Promise<string> {
  try { await promise; } catch (error) { return error instanceof DeaddropError ? error.code : `not coded: ${String(error)}`; }
  return "no error";
}
const setup = async () => {
  const store = memoryStore();
  const created = await createDataset({ store, dataset: "ds", random: seeded(1), passphrase: "correct horse", kdf });
  return { store, ...created, keyring: created.keyring! };
};

describe("datasets", () => {
  it("creates a plaintext dataset once", async () => {
    const store = memoryStore();
    expect(await inspectDataset(store, "ds")).toBeUndefined();
    expect(await createDataset({ store, dataset: "ds", random: seeded(1) })).toEqual({});
    expect(await inspectDataset(store, "ds")).toEqual({ encrypted: false, keyIds: [] });
    expect(await code(createDataset({ store, dataset: "ds", random: seeded(2), passphrase: "x", kdf }))).toBe("DEADDROP_DATASET_EXISTS");
  });

  it("creates an encrypted dataset without putting the key in storage", async () => {
    const { store, keyring, recoveryCode } = await setup();
    expect(keyring.current).toBe("k1");
    expect(recoveryCode).toMatch(/^([0-9A-HJKMNP-TV-Z]{4}-){7}[0-9A-HJKMNP-TV-Z]{4}$/);
    expect(await inspectDataset(store, "ds")).toEqual({ encrypted: true, keyIds: ["k1"] });
    for (const bytes of store.files.values()) expect(toHex(bytes)).not.toContain(toHex(keyring.keys["k1"]!));
  });
});

describe("unlocking", () => {
  it("unlocks with the passphrase, however it is Unicode-normalised", async () => {
    const store = memoryStore();
    const { keyring } = await createDataset({ store, dataset: "ds", random: seeded(1), passphrase: "café", kdf });
    expect(await unlockWithPassphrase(store, "ds", "café")).toEqual(keyring);
  });

  it("refuses a wrong passphrase", async () => {
    const { store } = await setup();
    expect(await code(unlockWithPassphrase(store, "ds", "wrong"))).toBe("DEADDROP_UNLOCK");
  });

  it("unlocks with the recovery code as a person might type it", async () => {
    const { store, keyring, recoveryCode } = await setup();
    const typed = recoveryCode!.toLowerCase().replace(/-/g, " ").replace(/0/g, "o").replace(/1/g, "l");
    expect(await unlockWithRecoveryCode(store, "ds", typed)).toEqual(keyring);
    expect(await code(unlockWithRecoveryCode(store, "ds", "0".repeat(32)))).toBe("DEADDROP_UNLOCK");
    expect(await code(unlockWithRecoveryCode(store, "ds", "too short"))).toBe("DEADDROP_UNLOCK");
  });

  it("skips wraps whose cost parameters exceed the limits instead of running them", async () => {
    const { store } = await setup();
    const [key] = [...store.files.keys()].filter((name) => name.includes("/keys/"));
    const file = decodeCbor(store.files.get(key!)!) as { wraps: Record<string, unknown>[] } & Record<string, unknown>;
    file.wraps = file.wraps.map((wrap) => (wrap["kind"] === "passphrase" ? { ...wrap, m: 1n << 40n } : wrap));
    store.files.set(key!, encodeCbor(file as never));
    expect(await code(unlockWithPassphrase(store, "ds", "correct horse"))).toBe("DEADDROP_UNLOCK");
  });
});

describe("rotation and passphrase changes", () => {
  it("rotates to a new current key that only the new recovery code opens", async () => {
    const { store, keyring, recoveryCode } = await setup();
    const rotated = await rotateKey({ store, dataset: "ds", random: seeded(2), keyring, passphrase: "correct horse", kdf });
    expect(rotated.keyring.current).toBe("k2");
    expect(Object.keys(rotated.keyring.keys).sort()).toEqual(["k1", "k2"]);
    expect(await unlockWithPassphrase(store, "ds", "correct horse")).toEqual(rotated.keyring);
    expect((await unlockWithRecoveryCode(store, "ds", recoveryCode!)).current).toBe("k1");
    expect(Object.keys((await unlockWithRecoveryCode(store, "ds", rotated.recoveryCode)).keys)).toEqual(["k2"]);
  });

  it("changes the passphrase and keeps the recovery code working", async () => {
    const { store, keyring, recoveryCode } = await setup();
    await changePassphrase({ store, dataset: "ds", random: seeded(3), keyring, newPassphrase: "new one", kdf });
    expect(await code(unlockWithPassphrase(store, "ds", "correct horse"))).toBe("DEADDROP_UNLOCK");
    expect(await unlockWithPassphrase(store, "ds", "new one")).toEqual(keyring);
    expect(await unlockWithRecoveryCode(store, "ds", recoveryCode!)).toEqual(keyring);
  });

  it("reports a keyring whose key differs from storage", async () => {
    const { store, keyring } = await setup();
    expect(await checkKeyring(store, "ds", keyring)).toEqual([]);
    expect(await checkKeyring(store, "ds", { current: "k1", keys: { k1: new Uint8Array(32) } })).toEqual(["k1"]);
    expect(await checkKeyring(store, "ds", { current: "raw", keys: { raw: new Uint8Array(32) } })).toEqual([]);
  });
});

describe("recovery code text", () => {
  it("round-trips any 20 bytes", () => {
    fc.assert(fc.property(fc.uint8Array({ minLength: 20, maxLength: 20 }), (bytes) => {
      expect(parseRecoveryCode(formatRecoveryCode(bytes))).toEqual(bytes);
    }));
  });
});
