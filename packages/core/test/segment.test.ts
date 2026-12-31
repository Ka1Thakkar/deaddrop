import { describe, expect, it } from "vitest";
import fc from "fast-check";
import vector from "../../../testdata/segment-v1-basic.json" with { type: "json" };
import { DeaddropError, decodeSegment, encodeCbor, encodeSegment, parseSegmentName, toHex, type Cell, type CborValue } from "@deaddrop-sync/core";

const site = "0123456789abcdef0123456789abcdef";
const sqlValue = fc.oneof(
  fc.constant(null),
  fc.bigInt({ min: -(2n ** 63n), max: 2n ** 63n - 1n }),
  fc.double({ noNaN: true }).filter((value) => !Object.is(value, -0)),
  fc.string(),
  fc.uint8Array({ maxLength: 16 }),
);
const cell: fc.Arbitrary<Cell> = fc.record({
  table: fc.constantFrom("items", "tags"),
  pk: fc.string({ minLength: 1, maxLength: 8 }),
  column: fc.constantFrom("-", "a", "b"),
  hlc: fc.bigInt({ min: 0n, max: 2n ** 63n - 1n }),
  site: fc.constant(site),
  value: sqlValue,
});

describe("segment format", () => {
  it("round-trips and names the file after its hash", () => {
    fc.assert(fc.property(fc.array(cell, { maxLength: 20 }), fc.integer({ min: 1, max: 1e9 }), (cells, seq) => {
      const encoded = encodeSegment({ dataset: "ds", site, seq, cells });
      expect(parseSegmentName(encoded.name)?.seq).toBe(seq);
      const decoded = decodeSegment(encoded.bytes, { dataset: "ds", site, name: encoded.name });
      expect(decoded).toEqual({ dataset: "ds", site, seq, cells });
    }));
  });

  it("matches the committed test vector byte for byte", async () => {
    const encoded = encodeSegment({ dataset: "ds", site, seq: 1, cells: [
      { table: "items", pk: "k1", column: "-", hlc: 1n << 16n, site, value: 1n },
      { table: "items", pk: "k1", column: "a", hlc: 1n << 16n, site, value: 0.5 },
      { table: "items", pk: "k1", column: "b", hlc: (1n << 16n) | 1n, site, value: "é" },
      { table: "items", pk: "k1", column: "c", hlc: 2n << 16n, site, value: new Uint8Array([0, 255]) },
      { table: "tags", pk: "k2", column: "-", hlc: 3n << 16n, site, value: 0n },
      { table: "tags", pk: "k2", column: "name", hlc: 3n << 16n, site, value: null },
    ]});
    expect(toHex(encoded.bytes)).toBe(vector.hex);
    expect(encoded.name).toBe(vector.name);
    // Check the trailing hash and the name with an independent SHA-256 (WebCrypto).
    const bytes = Uint8Array.from(vector.hex.match(/../g)!, (pair) => parseInt(pair, 16));
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes.subarray(0, bytes.length - 32)));
    expect(digest).toEqual(bytes.subarray(bytes.length - 32));
    expect(vector.name).toBe(`000000000001-${toHex(digest.subarray(0, 8))}.seg`);
  });

  it("rejects a body with a key format v1 does not define", async () => {
    const body: Record<string, CborValue> = { cells: [], dataset: "ds", hint: "x", seq: 1n, site };
    const encoded = encodeCbor(body);
    const head = new Uint8Array(11);
    head.set([0x44, 0x44, 0x52, 0x50, 0, 1, 1]);
    new DataView(head.buffer).setUint32(7, encoded.length);
    const framed = new Uint8Array([...head, ...encoded]);
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", framed));
    const bytes = new Uint8Array([...framed, ...digest]);
    const name = `000000000001-${toHex(digest.subarray(0, 8))}.seg`;
    expect(() => decodeSegment(bytes, { dataset: "ds", site, name })).toThrow(DeaddropError);
  });

  it("rejects integers SQLite cannot hold, wherever a cell has one", () => {
    const good: Cell = { table: "t", pk: "p", column: "a", hlc: 5n, site, value: 1n };
    const decode = (change: Partial<Cell>) => {
      const encoded = encodeSegment({ dataset: "ds", site, seq: 1, cells: [{ ...good, ...change }] });
      return decodeSegment(encoded.bytes, { dataset: "ds", site, name: encoded.name });
    };
    const [min, max] = [-(2n ** 63n), 2n ** 63n - 1n];
    for (const edge of [{ hlc: max }, { pk: min }, { pk: max }, { value: min }, { value: max }]) expect(() => decode(edge)).not.toThrow();
    for (const beyond of [{ hlc: max + 1n }, { pk: min - 1n }, { pk: max + 1n }, { value: min - 1n }, { value: max + 1n }]) {
      expect(() => decode(beyond)).toThrow(expect.objectContaining({ code: "DEADDROP_FORMAT" }) as Error);
    }
  });

  it("rejects every truncation, as a partially synced file would be", () => {
    const encoded = encodeSegment({ dataset: "ds", site, seq: 3, cells: [{ table: "t", pk: "p", column: "a", hlc: 5n, site, value: "v" }] });
    for (let length = 0; length < encoded.bytes.length; length += 1) {
      expect(() => decodeSegment(encoded.bytes.slice(0, length), { dataset: "ds", site, name: encoded.name })).toThrow(DeaddropError);
    }
  });

  it("rejects any flipped byte", () => {
    const encoded = encodeSegment({ dataset: "ds", site, seq: 3, cells: [{ table: "t", pk: "p", column: "a", hlc: 5n, site, value: "v" }] });
    fc.assert(fc.property(fc.nat({ max: encoded.bytes.length - 1 }), fc.integer({ min: 1, max: 255 }), (index, flip) => {
      const bytes = encoded.bytes.slice();
      bytes[index]! ^= flip;
      expect(() => decodeSegment(bytes, { dataset: "ds", site, name: encoded.name })).toThrow(DeaddropError);
    }));
  });

  it("rejects a segment moved to another site, dataset or seq", () => {
    const encoded = encodeSegment({ dataset: "ds", site, seq: 3, cells: [] });
    const other = "f".repeat(32);
    expect(() => decodeSegment(encoded.bytes, { dataset: "ds", site: other, name: encoded.name })).toThrow(/location/);
    expect(() => decodeSegment(encoded.bytes, { dataset: "other", site, name: encoded.name })).toThrow(/location/);
    const renamed = encoded.name.replace(/^\d{12}/, "000000000004");
    expect(() => decodeSegment(encoded.bytes, { dataset: "ds", site, name: renamed })).toThrow(/location/);
  });

  it("refuses a newer format with its own code, unless the file is damaged", async () => {
    const encoded = encodeSegment({ dataset: "ds", site, seq: 1, cells: [] });
    const bytes = encoded.bytes.slice();
    bytes[5] = 3;
    expect(() => decodeSegment(bytes, { dataset: "ds", site, name: encoded.name })).toThrow(expect.objectContaining({ code: "DEADDROP_FORMAT" }));
    const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes.subarray(0, -32)));
    bytes.set(hash, bytes.length - 32);
    expect(() => decodeSegment(bytes, { dataset: "ds", site, name: `000000000001-${toHex(hash.subarray(0, 8))}.seg` })).toThrow(
      expect.objectContaining({ code: "DEADDROP_FORMAT_TOO_NEW" }),
    );
  });

  it("ignores names that are not segments", () => {
    for (const name of ["000000000001-2ed1ae3b8d35a07f (conflicted copy).seg", ".DS_Store", "1-ab.seg", ".deaddrop-tmp-1"]) {
      expect(parseSegmentName(name)).toBeUndefined();
    }
  });

  it("decodes arbitrary bytes only with a coded error", () => {
    fc.assert(fc.property(fc.uint8Array({ maxLength: 200 }), (bytes) => {
      try {
        decodeSegment(bytes, { dataset: "ds", site, name: "000000000001-0000000000000000.seg" });
      } catch (error) {
        expect(error).toBeInstanceOf(DeaddropError);
      }
    }), { numRuns: 5_000 });
  });
});

describe("checkpoint files", () => {
  it("round-trip, and are not accepted under a segment name or the reverse", () => {
    const cells: Cell[] = [{ table: "t", pk: "p", column: "a", hlc: 5n, site, value: "v" }];
    const covers = ["000000000003-0123456789abcdef.seg"];
    const checkpoint = encodeSegment({ dataset: "ds", site, seq: 9, cells, covers }, undefined, "ckpt");
    expect(checkpoint.name).toMatch(/^000000000009-[0-9a-f]{16}\.ckpt$/);
    expect(parseSegmentName(checkpoint.name)).toMatchObject({ seq: 9, kind: "ckpt" });
    expect(decodeSegment(checkpoint.bytes, { dataset: "ds", site, name: checkpoint.name })).toMatchObject({ cells, covers });
    expect(() => decodeSegment(checkpoint.bytes, { dataset: "ds", site, name: checkpoint.name.replace(".ckpt", ".seg") })).toThrow(/kind/);
    const segment = encodeSegment({ dataset: "ds", site, seq: 9, cells });
    expect(() => decodeSegment(segment.bytes, { dataset: "ds", site, name: segment.name.replace(".seg", ".ckpt") })).toThrow(/kind/);
  });
});

describe("snapshot files", () => {
  const cells: Cell[] = [{ table: "t", pk: "p", column: "a", hlc: 5n, site, value: "v" }];
  const frontier = [`${site}/seg/000000000003-0123456789abcdef.seg`, `${"f".repeat(32)}/ckpt/000000000007-0123456789abcdef.ckpt`];

  it("round-trip with their frontier, and only under a .snap name", () => {
    const snapshot = encodeSegment({ dataset: "ds", site, seq: 4, cells, frontier }, undefined, "snap");
    expect(snapshot.name).toMatch(/^000000000004-[0-9a-f]{16}\.snap$/);
    expect(parseSegmentName(snapshot.name)).toMatchObject({ seq: 4, kind: "snap" });
    expect(decodeSegment(snapshot.bytes, { dataset: "ds", site, name: snapshot.name })).toMatchObject({ cells, frontier });
    expect(() => decodeSegment(snapshot.bytes, { dataset: "ds", site, name: snapshot.name.replace(".snap", ".ckpt") })).toThrow(/kind/);
  });

  it("refuse a frontier entry that is not a site's segment or checkpoint", () => {
    for (const bad of ["../x", `${site}/snap/000000000001-0123456789abcdef.snap`, `${site}/seg/1-ab.seg`, "nothex/seg/000000000001-0123456789abcdef.seg"]) {
      expect(() => encodeSegment({ dataset: "ds", site, seq: 1, cells, frontier: [bad] }, undefined, "snap")).toThrow(/frontier is malformed/);
    }
  });
});
