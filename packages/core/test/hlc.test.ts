import { describe, expect, it } from "vitest";
import fc from "fast-check";
import { hlcFromParts, hlcNext, hlcObserve, hlcPhysical } from "@deaddrop-sync/core";

const physical = fc.integer({ min: 0, max: 2 ** 47 - 1 });
const stamp = fc.tuple(physical, fc.integer({ min: 0, max: 0xffff })).map(([ms, counter]) => hlcFromParts(ms, counter));

describe("HLC", () => {
  it("packs physical time above the counter", () => {
    const value = hlcFromParts(1_800_000_000_123, 7);
    expect(hlcPhysical(value)).toBe(1_800_000_000_123);
    expect(value & 0xffffn).toBe(7n);
  });

  it("always moves strictly forward and never behind the wall clock", () => {
    fc.assert(fc.property(stamp, physical, (last, now) => {
      const next = hlcNext(last, now);
      expect(next > last).toBe(true);
      expect(next >= hlcFromParts(now, 0)).toBe(true);
    }));
  });

  it("stays monotonic when the wall clock jumps around", () => {
    fc.assert(fc.property(fc.array(physical, { minLength: 1, maxLength: 200 }), (clocks) => {
      let last = 0n;
      for (const now of clocks) {
        const next = hlcNext(last, now);
        expect(next > last).toBe(true);
        last = next;
      }
    }));
  });

  it("observing a received stamp makes every later local stamp exceed it", () => {
    fc.assert(fc.property(stamp, stamp, physical, (last, received, now) => {
      expect(hlcNext(hlcObserve(last, received), now) > received).toBe(true);
    }));
  });

});
