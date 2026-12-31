import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import fc from "fast-check";
import { hlcFromParts, hlcNext, hlcNextSql } from "@deaddrop-sync/core";

const physical = fc.integer({ min: 0, max: 2 ** 47 - 2 }); // One below the last millisecond: the very last stamp has no successor in 64 bits.
const stamp = fc.tuple(physical, fc.integer({ min: 0, max: 0xffff })).map(([ms, counter]) => hlcFromParts(ms, counter));

describe("HLC in SQL", () => {
  it("the SQL expression the triggers use agrees with the TypeScript implementation", () => {
    const database = new DatabaseSync(":memory:");
    const statement = database.prepare(`SELECT ${hlcNextSql("?", "?")} AS next`);
    statement.setReadBigInts(true);
    fc.assert(fc.property(stamp, physical, (last, now) => {
      const { next } = statement.get(last, now) as { next: bigint };
      expect(next).toBe(hlcNext(last, now));
    }), { numRuns: 500 });
    database.close();
  });
});
