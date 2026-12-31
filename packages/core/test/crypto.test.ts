import { describe, expect, it } from "vitest";
import fc from "fast-check";
import { sha256 } from "@noble/hashes/sha2.js";
import {
  DeaddropError, decodeCbor, decodeSegment, encodeCbor, encodeSegment, padmeLength, segmentName, toHex, validateKeyring,
  type Cell, type Keyring, type Random, type Segment,
} from "@deaddrop-sync/core";
import vector from "../../../testdata/segment-v1-sealed.json" with { type: "json" };

const site = "0123456789abcdef0123456789abcdef";
const key = (fill: number) => new Uint8Array(32).fill(fill);
const keyring: Keyring = { current: "k2", keys: { k1: key(1), k2: key(2) } };
const counter = (): Random => {
  let next = 0;
  return { bytes: (length) => Uint8Array.from({ length }, () => next++ & 0xff) };
};
const segment = (seq = 3, cells: Cell[] = [{ table: "t", pk: "p", column: "a", hlc: 5n, site, value: "secret-marker" }]): Segment =>
  ({ dataset: "ds", site, seq, cells });
const at = (name: string, where: Partial<{ dataset: string; site: string }> = {}) => ({ dataset: "ds", site, name, ...where });
const code = (fn: () => unknown) => {
  try { fn(); } catch (error) { return error instanceof DeaddropError ? error.code : `not coded: ${String(error)}`; }
  return "no error";
};

/** Re-frame a modified body the way storage could: valid length, hash and name. */
function reframe(bytes: Uint8Array, body: Uint8Array, seq: number): { bytes: Uint8Array; name: string } {
  const out = new Uint8Array(11 + body.length + 32);
  out.set(bytes.subarray(0, 7));
  new DataView(out.buffer).setUint32(7, body.length);
  out.set(body, 11);
  const hash = sha256(out.subarray(0, 11 + body.length));
  out.set(hash, 11 + body.length);
  return { bytes: out, name: segmentName(seq, hash) };
}
const bodyOf = (bytes: Uint8Array) => bytes.subarray(11, bytes.length - 32);

describe("sealed segments", () => {
  it("round-trip under any key in the keyring, as after a rotation", () => {
    const cell: fc.Arbitrary<Cell> = fc.record({
      table: fc.constant("t"), pk: fc.string({ minLength: 1, maxLength: 6 }), column: fc.constantFrom("-", "a"),
      hlc: fc.bigInt({ min: 0n, max: 2n ** 63n - 1n }), site: fc.constant(site),
      value: fc.oneof(fc.constant(null), fc.string(), fc.bigInt({ min: -9n, max: 9n }), fc.uint8Array({ maxLength: 40 })),
    });
    fc.assert(fc.property(fc.array(cell, { maxLength: 30 }), fc.constantFrom("k1", "k2"), (cells, current) => {
      const encoded = encodeSegment(segment(7, cells), { keyring: { ...keyring, current }, random: counter() });
      expect(decodeSegment(encoded.bytes, at(encoded.name), keyring)).toEqual(segment(7, cells));
    }), { numRuns: 200 });
  });

  it("matches the committed sealed test vector", () => {
    const encoded = encodeSegment(segment(1, [
      { table: "items", pk: "k1", column: "-", hlc: 1n << 16n, site, value: 1n },
      { table: "items", pk: "k1", column: "a", hlc: 1n << 16n, site, value: "hello" },
    ]), { keyring: { current: "k1", keys: { k1: Uint8Array.from({ length: 32 }, (_, i) => i) } }, random: counter() });
    expect(toHex(encoded.bytes)).toBe(vector.hex);
    expect(encoded.name).toBe(vector.name);
  });

  it("does not show the plaintext to storage", () => {
    const encoded = encodeSegment(segment(), { keyring, random: counter() });
    expect(toHex(encoded.bytes)).not.toContain(toHex(new TextEncoder().encode("secret-marker")));
    expect(encoded.bytes[6]).toBe(2);
  });

  it("refuses plaintext when a key is set, and sealed data without one", () => {
    const plain = encodeSegment(segment());
    expect(code(() => decodeSegment(plain.bytes, at(plain.name), keyring))).toBe("DEADDROP_PLAINTEXT");
    const sealed = encodeSegment(segment(), { keyring, random: counter() });
    expect(code(() => decodeSegment(sealed.bytes, at(sealed.name)))).toBe("DEADDROP_KEY_REQUIRED");
  });

  it("reports an unknown key id and a wrong key distinctly", () => {
    const sealed = encodeSegment(segment(), { keyring, random: counter() });
    expect(code(() => decodeSegment(sealed.bytes, at(sealed.name), { current: "k1", keys: { k1: key(1) } }))).toBe("DEADDROP_KEY_UNKNOWN");
    expect(code(() => decodeSegment(sealed.bytes, at(sealed.name), { current: "k2", keys: { k2: key(9) } }))).toBe("DEADDROP_DECRYPT");
  });

  it("refuses ciphertext that storage modified and re-framed", () => {
    const sealed = encodeSegment(segment(), { keyring, random: counter() });
    const envelope = decodeCbor(bodyOf(sealed.bytes)) as { ct: Uint8Array; keyId: string; nonce: Uint8Array };
    fc.assert(fc.property(fc.nat({ max: envelope.ct.length - 1 }), fc.integer({ min: 1, max: 255 }), (index, flip) => {
      const ct = envelope.ct.slice();
      ct[index]! ^= flip;
      const forged = reframe(sealed.bytes, encodeCbor({ ...envelope, ct }), 3);
      expect(code(() => decodeSegment(forged.bytes, at(forged.name), keyring))).toBe("DEADDROP_DECRYPT");
    }));
  });

  it("refuses a sealed segment moved to another seq, site or dataset, or relabelled to another key", () => {
    const sealed = encodeSegment(segment(), { keyring, random: counter() });
    const moved = sealed.name.replace(/^\d{12}/, "000000000004");
    expect(code(() => decodeSegment(sealed.bytes, at(moved), keyring))).toBe("DEADDROP_DECRYPT");
    expect(code(() => decodeSegment(sealed.bytes, at(sealed.name, { site: "f".repeat(32) }), keyring))).toBe("DEADDROP_DECRYPT");
    expect(code(() => decodeSegment(sealed.bytes, at(sealed.name, { dataset: "other" }), keyring))).toBe("DEADDROP_DECRYPT");
    const envelope = decodeCbor(bodyOf(sealed.bytes)) as { ct: Uint8Array; keyId: string; nonce: Uint8Array };
    const relabelled = reframe(sealed.bytes, encodeCbor({ ...envelope, keyId: "k1" }), 3);
    expect(code(() => decodeSegment(relabelled.bytes, at(relabelled.name), keyring))).toBe("DEADDROP_DECRYPT");
  });

  it("still reads a truncated sealed file as not yet arrived", () => {
    const sealed = encodeSegment(segment(), { keyring, random: counter() });
    for (let length = 0; length < sealed.bytes.length; length += 1) {
      expect(code(() => decodeSegment(sealed.bytes.slice(0, length), at(sealed.name), keyring))).toBe("DEADDROP_FORMAT");
    }
  });

  it("decodes arbitrary envelopes only with a coded error", () => {
    const sealed = encodeSegment(segment(), { keyring, random: counter() });
    fc.assert(fc.property(fc.dictionary(fc.constantFrom("ct", "keyId", "nonce", "x"), fc.oneof(fc.string(), fc.uint8Array({ maxLength: 40 }), fc.constantFrom("k1", "k2"))), (envelope) => {
      const forged = reframe(sealed.bytes, encodeCbor(envelope), 3);
      expect(code(() => decodeSegment(forged.bytes, at(forged.name), keyring))).toMatch(/^DEADDROP_(FORMAT|KEY_UNKNOWN|DECRYPT)$/);
    }), { numRuns: 2_000 });
  });
});

describe("PADMÉ padding", () => {
  it("never shrinks, adds at most 12% beyond small sizes, and is idempotent", () => {
    fc.assert(fc.property(fc.integer({ min: 0, max: 64 * 1024 * 1024 }), (length) => {
      const padded = padmeLength(length);
      expect(padded).toBeGreaterThanOrEqual(length);
      if (length >= 256) expect(padded / length).toBeLessThanOrEqual(1.12);
      expect(padmeLength(padded)).toBe(padded);
    }));
  });
});

describe("keyring validation", () => {
  it("rejects short keys, bad ids and a missing current key", () => {
    expect(code(() => validateKeyring({ current: "k1", keys: { k1: new Uint8Array(16) } }))).toBe("DEADDROP_KEY");
    expect(code(() => validateKeyring({ current: "bad id", keys: { "bad id": key(1) } }))).toBe("DEADDROP_KEY");
    expect(code(() => validateKeyring({ current: "k3", keys: { k1: key(1) } }))).toBe("DEADDROP_KEY");
    expect(code(() => validateKeyring(keyring))).toBe("no error");
  });
});
