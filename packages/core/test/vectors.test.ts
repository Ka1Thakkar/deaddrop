import { describe, expect, it } from "vitest";
import {
  createDataset, datasetRoot, enableForgetting, decodeCbor, decodeSegment, encodeSegment, toHex, unlockWithPassphrase, unlockWithRecoveryCode,
  type BlobStore, type Cell, type Random,
} from "@deaddrop-sync/core";

/**
 * Format v1 test vectors for checkpoints, snapshots, dataset.cbor and key
 * files, committed in
 * testdata/files-v1.json. Format v1 is frozen: if this test fails, the change
 * alters the bytes on disk, and needs a new format version, not a new vector.
 */

const site = "0123456789abcdef0123456789abcdef";
const other = "fedcba9876543210fedcba9876543210";
const cells: Cell[] = [
  { table: "items", pk: "k1", column: "-", hlc: 1n << 16n, site, value: 1n },
  { table: "items", pk: "k1", column: "a", hlc: (2n << 16n) | 1n, site, value: "hello" },
  { table: "items", pk: "k2", column: "-", hlc: 3n << 16n, site: other, value: 0n },
];
const counter = (): Random => {
  let next = 0;
  return { bytes: (length) => Uint8Array.from({ length }, () => next++ & 0xff) };
};
const keyring = { current: "k1", keys: { k1: Uint8Array.from({ length: 32 }, (_, index) => index) } };
const covers = ["000000000001-0000000000000000.seg", "000000000002-1111111111111111.seg"];
const frontier = [`${site}/ckpt/000000000002-2222222222222222.ckpt`, `${other}/seg/000000000007-3333333333333333.seg`];

const files = {
  checkpoint: encodeSegment({ dataset: "ds", site, seq: 2, cells: cells.slice(0, 2), covers }, undefined, "ckpt"),
  snapshot: encodeSegment({ dataset: "ds", site, seq: 1, cells, frontier }, undefined, "snap"),
  sealedCheckpoint: encodeSegment({ dataset: "ds", site, seq: 2, cells: cells.slice(0, 2), covers }, { keyring, random: counter() }, "ckpt"),
};
const kinds = { checkpoint: 3, snapshot: 5, sealedCheckpoint: 4 } as const;

/** An encrypted dataset created with a fixed random source, a fixed passphrase and a cheap KDF. */
async function createdDataset() {
  const stored = new Map<string, Uint8Array>();
  const store: BlobStore = {
    async put(key, bytes) { stored.set(key, bytes); },
    async get(key) { return stored.get(key); },
    async list(prefix) { return [...stored.keys()].filter((key) => key.startsWith(prefix)); },
    async delete(key) { stored.delete(key); },
  };
  const created = await createDataset({ store, dataset: "ds", random: counter(), passphrase: "correct horse", kdf: { m: 8, t: 1, p: 1 } });
  const root = datasetRoot("ds");
  return { store, created, marker: stored.get(`${root}/dataset.cbor`)!, keyFile: stored.get(`${root}/keys/k1.cbor`)! };
}

describe("format v1 test vectors", () => {
  it("encodes every v1 file to the committed bytes", async () => {
    const vectors = Object.fromEntries(Object.entries(files).map(([label, file]) => [label, { name: file.name, hex: toHex(file.bytes) }]));
    const { created, marker, keyFile } = await createdDataset();
    const dataset = {
      passphrase: "correct horse",
      recoveryCode: created.recoveryCode,
      key: toHex(created.keyring!.keys["k1"]!),
      datasetCbor: toHex(marker),
      keyFile: toHex(keyFile),
    };
    const note = "Key bytes 00..1f and nonce bytes 00..17 for sealedCheckpoint. The dataset was created with every random byte "
      + "taken from a counter 00, 01, 02, … and Argon2id m=8 t=1 p=1. Inputs in packages/core/test/vectors.test.ts.";
    await expect(`${JSON.stringify({ note, ...vectors, dataset }, null, 2)}\n`).toMatchFileSnapshot("../../../testdata/files-v1.json");
  });

  it("frames each one as the spec says, checked with an independent SHA-256", async () => {
    for (const [label, file] of Object.entries(files) as [keyof typeof files, (typeof files)[keyof typeof files]][]) {
      const { bytes, name } = file;
      expect(toHex(bytes.subarray(0, 6))).toBe("444452500001");
      expect(bytes[6]).toBe(kinds[label]);
      expect(new DataView(bytes.buffer, bytes.byteOffset).getUint32(7)).toBe(bytes.length - 11 - 32);
      const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes.subarray(0, bytes.length - 32)));
      expect(digest).toEqual(bytes.subarray(bytes.length - 32));
      const extension = label === "snapshot" ? "snap" : "ckpt";
      expect(name).toBe(`${label === "snapshot" ? "000000000001" : "000000000002"}-${toHex(digest.subarray(0, 8))}.${extension}`);
    }
  });

  it("decodes back to what was written", () => {
    expect(decodeSegment(files.checkpoint.bytes, { dataset: "ds", site, name: files.checkpoint.name }))
      .toEqual({ dataset: "ds", site, seq: 2, cells: cells.slice(0, 2), covers });
    expect(decodeSegment(files.snapshot.bytes, { dataset: "ds", site, name: files.snapshot.name }))
      .toEqual({ dataset: "ds", site, seq: 1, cells, frontier });
    expect(decodeSegment(files.sealedCheckpoint.bytes, { dataset: "ds", site, name: files.sealedCheckpoint.name }, keyring))
      .toEqual({ dataset: "ds", site, seq: 2, cells: cells.slice(0, 2), covers });
  });

  it("writes dataset.cbor and key files with exactly the fields the spec lists, and they unlock", async () => {
    const { store, created, marker, keyFile } = await createdDataset();
    expect(decodeCbor(marker)).toEqual({ dataset: "ds", encrypted: true, format: 1n });
    const file = decodeCbor(keyFile) as Record<string, unknown>;
    expect(Object.keys(file).sort()).toEqual(["check", "created", "keyId", "wraps"]);
    expect(file["keyId"]).toBe("k1");
    expect((file["check"] as Uint8Array).length).toBe(16);
    const wraps = file["wraps"] as Record<string, unknown>[];
    expect(wraps.map((wrap) => Object.keys(wrap).sort())).toEqual([
      ["ct", "kind", "m", "nonce", "p", "salt", "t"],
      ["ct", "kind", "nonce", "salt"],
    ]);
    expect(wraps.map((wrap) => wrap["kind"])).toEqual(["passphrase", "recovery"]);
    expect(created.recoveryCode).toMatch(/^[0-9A-HJKMNP-TV-Z]{4}(-[0-9A-HJKMNP-TV-Z]{4}){7}$/);
    const key = created.keyring!.keys["k1"];
    expect((await unlockWithPassphrase(store, "ds", "correct horse")).keys["k1"]).toEqual(key);
    expect((await unlockWithRecoveryCode(store, "ds", created.recoveryCode!)).keys["k1"]).toEqual(key);
  });
});

/** Format v2 is only written to datasets that forget deletions: the marker, and snapshots with a floor. */
describe("format v2 test vectors", () => {
  const floor = 1_700_000_000_000;
  const snapshot = { dataset: "ds", site, seq: 1, cells, frontier, floor };
  const plain = encodeSegment(snapshot, undefined, "snap");
  const sealed = encodeSegment(snapshot, { keyring, random: counter() }, "snap");

  it("encodes every v2 file to the committed bytes", async () => {
    const { store } = await createdDataset();
    await enableForgetting({ store, dataset: "ds", clock: { now: () => 1_800_000_000_000 } });
    const marker = (await store.get(`${datasetRoot("ds")}/dataset.cbor`))!;
    expect(decodeCbor(marker)).toEqual({
      dataset: "ds", encrypted: true, format: 2n,
      forget: { delay: 604_800_000n, expire: 7_776_000_000n, since: 1_800_000_000_000n },
    });
    const vectors = Object.fromEntries(Object.entries({ snapshot: plain, sealedSnapshot: sealed }).map(([label, file]) => [label, { name: file.name, hex: toHex(file.bytes) }]));
    const note = "Key bytes 00..1f and nonce bytes 00..17 for sealedSnapshot. Inputs in packages/core/test/vectors.test.ts.";
    await expect(`${JSON.stringify({ note, ...vectors, datasetCbor: toHex(marker) }, null, 2)}\n`).toMatchFileSnapshot("../../../testdata/files-v2.json");
  });

  it("says version 2 in the header, names the floor, and decodes back", () => {
    for (const [file, kind, keys] of [[plain, 5, undefined], [sealed, 6, keyring]] as const) {
      expect(toHex(file.bytes.subarray(0, 7))).toBe(`4444525000020${kind}`);
      expect(file.name).toMatch(/^000000000001-[0-9a-f]{16}-001700000000000\.snap$/);
      expect(decodeSegment(file.bytes, { dataset: "ds", site, name: file.name }, keys)).toEqual(snapshot);
    }
  });
});
