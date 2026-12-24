import { describe, expect, it } from "vitest";
import { custom, lww, type Resolver, type Schema } from "@byob-sync/core";
import { memoryStore, openDevice, settle } from "./devices.ts";

const DDL = "CREATE TABLE daily (day TEXT PRIMARY KEY, quote, seen)";
const schemaWith = (resolver: Resolver): Schema => ({ daily: { pk: "day", columns: { quote: custom(resolver), seen: lww() } } });
const EARLIEST = schemaWith((a, b) => (a.writtenAt <= b.writtenAt ? a : b));

describe("custom(resolver)", () => {
  it("the earliest of concurrent picks wins on every device", async () => {
    const store = memoryStore();
    const devices = [];
    for (let n = 0; n < 3; n += 1) devices.push(await openDevice(store, EARLIEST, DDL));
    devices[0]!.at(20, "INSERT INTO daily VALUES ('mon', 'late', 0)");
    devices[1]!.at(10, "INSERT INTO daily VALUES ('mon', 'early', 0)");
    devices[2]!.at(30, "INSERT INTO daily VALUES ('mon', 'latest', 0)");
    await settle(...devices);
    devices.push(await openDevice(store, EARLIEST, DDL));
    await settle(...devices);
    for (const device of devices) {
      expect(device.rows("SELECT quote FROM daily")).toEqual([["early"]]);
      expect(await device.engine.conflicts()).toEqual([]);
    }
  });

  it("a later edit by someone who saw the result replaces it, and other columns do not disturb it", async () => {
    const store = memoryStore();
    const a = await openDevice(store, EARLIEST, DDL);
    const b = await openDevice(store, EARLIEST, DDL);
    a.at(20, "INSERT INTO daily VALUES ('mon', 'late', 0)");
    b.at(10, "INSERT INTO daily VALUES ('mon', 'early', 0)");
    await settle(a, b);
    a.at(30, "UPDATE daily SET seen = 1");
    await settle(a, b);
    expect(b.rows("SELECT quote, seen FROM daily")).toEqual([["early", 1]]);
    b.at(40, "UPDATE daily SET quote = 'changed my mind'");
    await settle(a, b);
    for (const device of [a, b]) expect(device.rows("SELECT quote FROM daily")).toEqual([["changed my mind"]]);
  });

  it("converges even when the resolver is neither commutative nor associative", async () => {
    const first: Resolver = (a) => a;
    const odd: Resolver = (a, b) => (String(a.value).length % 2 ? b : a);
    for (const resolver of [first, odd]) {
      const store = memoryStore();
      const devices = [];
      for (let n = 0; n < 4; n += 1) {
        const device = await openDevice(store, schemaWith(resolver), DDL);
        device.at(10 + ((n * 7) % 4), `INSERT INTO daily VALUES ('mon', '${"x".repeat(n + 1)}', 0)`);
        devices.push(device);
      }
      await settle(...devices);
      const results = devices.map((device) => JSON.stringify(device.rows("SELECT quote FROM daily")));
      expect(new Set(results).size).toBe(1);
    }
  });

  it("fails the sync, keeping what was there, when the resolver returns something else", async () => {
    const store = memoryStore();
    const broken = schemaWith(((a: object) => ({ ...a })) as unknown as Resolver);
    const a = await openDevice(store, broken, DDL);
    const b = await openDevice(store, broken, DDL);
    a.at(20, "INSERT INTO daily VALUES ('mon', 'x', 0)");
    b.at(10, "INSERT INTO daily VALUES ('mon', 'y', 0)");
    await a.engine.sync();
    await expect(b.engine.sync()).rejects.toMatchObject({ code: "BYOB_RESOLVER" });
    expect(b.rows("SELECT quote FROM daily")).toEqual([["y"]]);
  });
});
