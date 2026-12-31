import { describe, expect, it } from "vitest";
import { custom, lww, type Resolver, type Schema } from "@deaddrop-sync/core";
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

  it("does not replace a value that arrived before the row it belongs to", async () => {
    const store = memoryStore();
    const [a, b, c] = [await openDevice(store, EARLIEST, DDL), await openDevice(store, EARLIEST, DDL), await openDevice(store, EARLIEST, DDL)];
    a.at(1, "INSERT INTO daily VALUES ('mon', 'first', 0)");
    await a.engine.sync();
    const [creation] = [...store.files].filter(([key]) => key.endsWith(".seg"));
    await b.engine.sync();
    b.at(10, "UPDATE daily SET quote = 'early'");
    await b.engine.sync();
    // c gets b's file first, so it does not know the row exists.
    store.files.delete(creation![0]);
    await c.engine.pull();
    c.at(20, "INSERT INTO daily VALUES ('mon', 'late', 0)");
    // Nor when the app writes again before it was shown that value.
    c.at(21, "UPDATE daily SET quote = 'later'");
    c.at(22, "INSERT OR REPLACE INTO daily VALUES ('mon', 'latest', 0)");
    store.files.set(...creation!);
    await settle(a, b, c);
    for (const device of [a, b, c]) expect(device.rows("SELECT quote FROM daily")).toEqual([["early"]]);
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

  it("keeps syncing with the newest value, and reports it, when the resolver throws or returns something else", async () => {
    const copies = ((a: object) => ({ ...a })) as unknown as Resolver;
    const throws: Resolver = () => { throw new TypeError("boom"); };
    for (const [resolver, message] of [[copies, /must return one of its arguments/], [throws, /boom/]] as const) {
      const store = memoryStore();
      const broken = schemaWith(resolver);
      const a = await openDevice(store, broken, DDL);
      const b = await openDevice(store, broken, DDL);
      a.at(20, "INSERT INTO daily VALUES ('mon', 'x', 0)");
      b.at(10, "INSERT INTO daily VALUES ('mon', 'y', 0)");
      await a.engine.sync();
      const { pull, flush } = await b.engine.sync();
      expect(pull.resolverErrors).toMatchObject([{ code: "DEADDROP_RESOLVER", message: expect.stringMatching(message) }]);
      expect(flush.cells).toBeGreaterThan(0);
      await settle(a, b);
      for (const device of [a, b]) expect(device.rows("SELECT quote FROM daily")).toEqual([["x"]]);
      expect((await b.engine.pull()).resolverErrors).toBeUndefined();
    }
  });

  it("reports a resolver that failed while an upgrade merged what was parked", async () => {
    const store = memoryStore();
    const throws = schemaWith(() => { throw new TypeError("boom"); });
    const without: Schema = { daily: { pk: "day", columns: { seen: lww() } } };
    const devices = [await openDevice(store, throws, DDL), await openDevice(store, throws, DDL)];
    devices[0]!.at(20, "INSERT INTO daily VALUES ('mon', 'x', 0)");
    devices[1]!.at(10, "INSERT INTO daily VALUES ('mon', 'y', 0)");
    for (const device of devices) await device.engine.flush();
    const old = await openDevice(store, without, "CREATE TABLE daily (day TEXT PRIMARY KEY, seen)");
    await old.engine.pull();
    await old.upgrade(throws, "ALTER TABLE daily ADD COLUMN quote");
    expect(old.rows("SELECT quote FROM daily")).toEqual([["x"]]);
    expect((await old.engine.pull()).resolverErrors).toHaveLength(1);
    expect((await old.engine.pull()).resolverErrors).toBeUndefined();
  });
});
