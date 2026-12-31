import { describe, expect, it } from "vitest";
import fc from "fast-check";
import { DeaddropError, decodeCbor, encodeCbor, toHex, type CborValue } from "@deaddrop-sync/core";

const hex = (value: string) => Uint8Array.from(value.match(/../g)!.map((byte) => parseInt(byte, 16)));

const leaf: fc.Arbitrary<CborValue> = fc.oneof(
  fc.constant(null),
  fc.boolean(),
  fc.bigInt({ min: -(2n ** 64n), max: 2n ** 64n - 1n }),
  fc.double({ noNaN: true }).filter((value) => !Object.is(value, -0)),
  fc.string({ unit: "binary" }),
  fc.uint8Array({ maxLength: 40 }),
);
const { value: cborValue } = fc.letrec<{ value: CborValue }>((tie) => ({
  value: fc.oneof(
    { depthSize: "small", withCrossShrink: true },
    leaf,
    fc.array(tie("value"), { maxLength: 5 }),
    fc.dictionary(fc.string(), tie("value"), { maxKeys: 5 }).map((record) => record as CborValue),
  ),
}));

function normalise(value: CborValue): unknown {
  if (Array.isArray(value)) return value.map(normalise);
  if (value && typeof value === "object" && !(value instanceof Uint8Array)) {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, normalise(item as CborValue)]));
  }
  return value;
}

describe("deterministic CBOR", () => {
  it("round-trips every supported value", () => {
    fc.assert(fc.property(cborValue, (value) => {
      expect(normalise(decodeCbor(encodeCbor(value)))).toEqual(normalise(value));
    }));
  });

  it("encodes the same map identically whatever the insertion order", () => {
    fc.assert(fc.property(fc.dictionary(fc.string(), leaf, { maxKeys: 8 }), (record) => {
      const reversed = Object.fromEntries(Object.entries(record).reverse());
      expect(toHex(encodeCbor(reversed))).toBe(toHex(encodeCbor(record)));
    }));
  });

  it("matches the committed test vectors", () => {
    expect(toHex(encodeCbor(0n))).toBe("00");
    expect(toHex(encodeCbor(23n))).toBe("17");
    expect(toHex(encodeCbor(24n))).toBe("1818");
    expect(toHex(encodeCbor(-1n))).toBe("20");
    expect(toHex(encodeCbor(2n ** 64n - 1n))).toBe("1bffffffffffffffff");
    expect(toHex(encodeCbor(-(2n ** 64n)))).toBe("3bffffffffffffffff");
    expect(toHex(encodeCbor(1))).toBe("fb3ff0000000000000");
    expect(toHex(encodeCbor("é"))).toBe("62c3a9");
    expect(toHex(encodeCbor(new Uint8Array([1, 2])))).toBe("420102");
    expect(toHex(encodeCbor({ b: null, a: [true, false] }))).toBe("a2616182f5f46162f6");
    expect(toHex(encodeCbor({ aa: 0n, b: 0n }))).toBe("a261620062616100");
  });

  it.each([
    ["non-shortest integer", "1817"],
    ["trailing bytes", "0000"],
    ["indefinite-length array", "9fff"],
    ["unsorted map keys", "a2616200616100"],
    ["duplicate map keys", "a2616100616100"],
    ["non-text map key", "a10000"],
    ["half-precision float", "f93c00"],
    ["invalid UTF-8", "61ff"],
    ["truncated input", "1a0000"],
    ["tag", "c000"],
  ])("rejects %s", (_, bytes) => {
    expect(() => decodeCbor(hex(bytes))).toThrow(DeaddropError);
  });

  it("rejects arbitrary bytes only with a coded error", () => {
    fc.assert(fc.property(fc.uint8Array({ maxLength: 64 }), (bytes) => {
      try {
        decodeCbor(bytes);
      } catch (error) {
        expect(error).toBeInstanceOf(DeaddropError);
      }
    }), { numRuns: 5_000 });
  });
});
