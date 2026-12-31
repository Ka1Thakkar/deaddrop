/** Moving a dataset to other storage with `copyDataset`. */

import { describe, expect, it } from "vitest";
import { changePassphrase, copyDataset, counter, createDataset, listDatasets, lww, rotateKey, unlockWithPassphrase, type BlobStore, type Schema, type SyncOptions } from "@deaddrop-sync/core";
import { Prng } from "@deaddrop-sync/sim";
import { memoryStore, openDevice, settle } from "./devices.ts";

const SCHEMA: Schema = { notes: { pk: "id", columns: { body: lww({ preserve: true }), opened: counter() } } };
const DDL = "CREATE TABLE notes (id TEXT PRIMARY KEY, body, opened INTEGER NOT NULL DEFAULT 0)";
const dataset = "policies";
const kdf = { m: 8, t: 1, p: 1 };

type Device = Awaited<ReturnType<typeof openDevice>>;
/** The same database, opened with other storage. */
const moveTo = (device: Device, store: BlobStore, options: Partial<SyncOptions> = {}) => openDevice(store, SCHEMA, "", options, device.database);
const state = async (device: Device) => ({
  notes: device.rows("SELECT * FROM notes ORDER BY id"),
  conflicts: (await device.engine.conflicts()).map((conflict) => `${String(conflict.pk)}: ${String(conflict.value)}`).sort(),
});

describe("copyDataset", () => {
  it("gives a new device everything, including what other devices wrote", async () => {
    const [from, to] = [memoryStore(), memoryStore()];
    const [a, b] = [await openDevice(from, SCHEMA, DDL), await openDevice(from, SCHEMA, DDL)];
    a.at(1, "INSERT INTO notes VALUES ('a', 'by a', 1)");
    b.at(2, "INSERT INTO notes VALUES ('b', 'by b', 2)");
    await settle(a, b);
    const before = new Map(from.files);

    expect(await copyDataset({ from, to, dataset })).toMatchObject({ copied: from.files.size - 1, alreadyThere: 0, damaged: [], unconfirmed: [] });
    expect(to.files).toEqual(from.files);
    expect(from.files).toEqual(before);
    expect(await listDatasets(to)).toEqual([dataset]);

    const moved = await moveTo(a, to);
    moved.at(3, "UPDATE notes SET body = 'by a, about b', opened = opened + 1 WHERE id = 'b'");
    expect((await moved.engine.sync()).pull.vanished).toBe(0);
    const c = await openDevice(to, SCHEMA, DDL);
    await c.engine.sync();
    expect(c.rows("SELECT * FROM notes ORDER BY id")).toEqual([["a", "by a", 1], ["b", "by a, about b", 3]]);
  });

  it("adds only what is missing when it runs again, whatever stopped it before", async () => {
    const [from, to] = [memoryStore(), memoryStore()];
    const a = await openDevice(from, SCHEMA, DDL);
    for (let key = 0; key < 12; key += 1) {
      a.at(key, `INSERT INTO notes VALUES ('k${key}', 'text ${key}', 0)`);
      await a.engine.sync();
    }
    let puts = 0;
    const failing: BlobStore = { ...to, async put(key, bytes) { if (++puts > 5) throw new Error("disk full"); await to.put(key, bytes); } };
    await expect(copyDataset({ from, to: failing, dataset })).rejects.toThrow("disk full");
    expect([...to.files.keys()].some((key) => key.endsWith("dataset.cbor"))).toBe(false);
    const [partial] = to.files.keys();
    to.files.set(partial!, to.files.get(partial!)!.slice(0, 20));

    const already = to.files.size;
    const progress: [number, number][] = [];
    const report = await copyDataset({ from, to, dataset, onProgress: (done, total) => progress.push([done, total]) });
    expect(report).toMatchObject({ copied: 12 - already + 1, alreadyThere: already - 1, damaged: [], unconfirmed: [] });
    expect(to.files).toEqual(from.files);
    expect(progress.at(-1)).toEqual([12, 12]);
    expect(await copyDataset({ from, to, dataset })).toMatchObject({ copied: 0, copiedBytes: 0, alreadyThere: 12 });
  });

  it("leaves out damaged files and names them, and ignores files that are not deaddrop's", async () => {
    const [from, to] = [memoryStore(), memoryStore()];
    const a = await openDevice(from, SCHEMA, DDL);
    for (const id of ["one", "two"]) {
      a.at(1, `INSERT INTO notes VALUES ('${id}', 'text', 0)`);
      await a.engine.sync();
    }
    const [first, second] = [...from.files.keys()].filter((key) => key.endsWith(".seg"));
    from.files.set(first!, from.files.get(first!)!.slice(0, -1));
    from.files.set(second!.replace(".seg", " (conflicted copy).seg"), new Uint8Array([1]));
    from.files.set(`deaddrop/v1/${dataset}/.DS_Store`, new Uint8Array([1]));
    const listedOnly = second!.replace(/\d{12}/, "000000000099");
    const lagging: BlobStore = { ...from, async list(prefix) { return [...await from.list(prefix), listedOnly]; } };
    expect(await copyDataset({ from: lagging, to, dataset })).toMatchObject({ copied: 1, damaged: [first, listedOnly].sort() });
    expect([...to.files.keys()].sort()).toEqual([`deaddrop/v1/${dataset}/dataset.cbor`, second].sort());
  });

  it("names files the new storage does not show yet", async () => {
    const [from, to] = [memoryStore(), memoryStore()];
    const a = await openDevice(from, SCHEMA, DDL);
    a.at(1, "INSERT INTO notes VALUES ('n', 'text', 0)");
    await a.engine.sync();
    const [segment] = [...from.files.keys()].filter((key) => key.endsWith(".seg"));
    const late: BlobStore = { ...to, async get(key) { return key === segment ? undefined : to.get(key); } };
    expect((await copyDataset({ from, to: late, dataset })).unconfirmed).toEqual([segment]);
    expect((await copyDataset({ from, to, dataset })).unconfirmed).toEqual([]);
  });

  it("refuses to mix two datasets of one name, and to copy one that is not there", async () => {
    const [from, to] = [memoryStore(), memoryStore()];
    for (const store of [from, to]) {
      const device = await openDevice(store, SCHEMA, DDL);
      device.at(1, "INSERT INTO notes VALUES ('n', 'text', 0)");
      await device.engine.sync();
    }
    const before = new Map(to.files);
    await expect(copyDataset({ from, to, dataset })).rejects.toMatchObject({ code: "DEADDROP_DATASET_EXISTS" });
    expect(to.files).toEqual(before);
    await expect(copyDataset({ from, to, dataset: "other" })).rejects.toMatchObject({ code: "DEADDROP_DATASET" });
    const encrypted = memoryStore();
    await createDataset({ store: encrypted, dataset, random: new Prng(1), passphrase: "secret", kdf });
    await expect(copyDataset({ from, to: encrypted, dataset })).rejects.toMatchObject({ code: "DEADDROP_ENCRYPTION_MISMATCH" });
  });

  it("copies an encrypted dataset without its key, and keeps a passphrase changed since", async () => {
    const [from, to] = [memoryStore(), memoryStore()];
    const { keyring } = await createDataset({ store: from, dataset, random: new Prng(2), passphrase: "old", kdf });
    const a = await openDevice(from, SCHEMA, DDL, { keyring: keyring! });
    a.at(1, "INSERT INTO notes VALUES ('n', 'sealed', 0)");
    await a.engine.sync();
    expect(await copyDataset({ from, to, dataset })).toMatchObject({ copied: 2, damaged: [] });
    await changePassphrase({ store: to, dataset, random: new Prng(3), keyring: keyring!, newPassphrase: "new", kdf });
    expect(await copyDataset({ from, to, dataset })).toMatchObject({ copied: 0, alreadyThere: 2 });
    const c = await openDevice(to, SCHEMA, DDL, { keyring: await unlockWithPassphrase(to, dataset, "new") });
    await c.engine.sync();
    expect(c.rows("SELECT body FROM notes")).toEqual([["sealed"]]);

    const other = memoryStore();
    await createDataset({ store: other, dataset, random: new Prng(4), passphrase: "old", kdf });
    await expect(copyDataset({ from, to: other, dataset })).rejects.toMatchObject({ code: "DEADDROP_KEY_MISMATCH" });
  });

  it("never replaces the new storage's key files, and reports the ones that differ", async () => {
    const [from, to] = [memoryStore(), memoryStore()];
    const { keyring } = await createDataset({ store: from, dataset, random: new Prng(5), passphrase: "old", kdf });
    const a = await openDevice(from, SCHEMA, DDL, { keyring: keyring! });
    a.at(1, "INSERT INTO notes VALUES ('n', 'first', 0)");
    await a.engine.sync();
    await copyDataset({ from, to, dataset });
    const key = (id: string) => `deaddrop/v1/${dataset}/keys/${id}.cbor`;

    // Changed in the new storage, whose listing does not show the file yet.
    await changePassphrase({ store: to, dataset, random: new Prng(6), keyring: keyring!, newPassphrase: "new", kdf });
    const lagging: BlobStore = { ...to, async list(prefix) { return (await to.list(prefix)).filter((name) => !name.includes("/keys/")); } };
    expect(await copyDataset({ from, to: lagging, dataset })).toMatchObject({ copied: 0, keptKeyFiles: [key("k1")], keyConflicts: [] });
    expect(Object.keys((await unlockWithPassphrase(to, dataset, "new")).keys)).toEqual(["k1"]);

    // Rotated in both: what the old storage got under a shared key still comes over.
    const there = await rotateKey({ store: to, dataset, random: new Prng(7), keyring: keyring!, passphrase: "new", kdf });
    const here = await rotateKey({ store: from, dataset, random: new Prng(8), keyring: keyring!, passphrase: "old", kdf });
    a.at(2, "INSERT INTO notes VALUES ('late', 'under the first key', 0)");
    await a.engine.sync();
    const b = await openDevice(from, SCHEMA, DDL, { keyring: here.keyring });
    await b.engine.sync();
    b.at(3, "INSERT INTO notes VALUES ('other', 'under the lost key', 0)");
    await b.engine.sync();
    const report = await copyDataset({ from, to, dataset });
    expect(report).toMatchObject({ copied: 1, damaged: [], keptKeyFiles: [key("k1")], keyConflicts: [key("k2")] });
    expect(report.lockedOut).toHaveLength(1);
    const c = await openDevice(to, SCHEMA, DDL, { keyring: there.keyring });
    expect((await c.engine.sync()).pull.rejected).toBe(0);
    expect(c.rows("SELECT body FROM notes ORDER BY id")).toEqual([["under the first key"], ["first"]]);

    // The device that wrote the rest brings it over itself, once it has the new storage's keys.
    const moved = await moveTo(b, to, { keyring: await unlockWithPassphrase(to, dataset, "new") });
    await settle(moved, c);
    expect(c.rows("SELECT body FROM notes ORDER BY id")).toEqual([["under the first key"], ["first"], ["under the lost key"]]);
  });

  it("recovers from a dataset.cbor that was cut short in either storage", async () => {
    const [from, to] = [memoryStore(), memoryStore()];
    const a = await openDevice(from, SCHEMA, DDL);
    a.at(1, "INSERT INTO notes VALUES ('n', 'text', 0)");
    await a.engine.sync();
    const marker = `deaddrop/v1/${dataset}/dataset.cbor`;
    const whole = from.files.get(marker)!;
    from.files.set(marker, whole.slice(0, 10));
    expect((await copyDataset({ from, to, dataset })).damaged).toEqual([marker]);
    from.files.set(marker, whole);
    to.files.set(marker, whole.slice(0, 10));
    expect(await copyDataset({ from, to, dataset })).toMatchObject({ damaged: [], unconfirmed: [] });
    expect(to.files).toEqual(from.files);
  });

  it("does not let a new dataset be created over a copy that stopped", async () => {
    const [from, to] = [memoryStore(), memoryStore()];
    const { keyring } = await createDataset({ store: from, dataset, random: new Prng(9), passphrase: "old", kdf });
    const a = await openDevice(from, SCHEMA, DDL, { keyring: keyring! });
    a.at(1, "INSERT INTO notes VALUES ('n', 'text', 0)");
    await a.engine.sync();
    const failing: BlobStore = { ...to, async put(key, bytes) { if (key.endsWith("dataset.cbor")) throw new Error("offline"); await to.put(key, bytes); } };
    await expect(copyDataset({ from, to: failing, dataset })).rejects.toThrow("offline");
    await expect(createDataset({ store: to, dataset, random: new Prng(10), passphrase: "mine", kdf })).rejects.toMatchObject({ code: "DEADDROP_DATASET_EXISTS" });
    expect(await copyDataset({ from, to, dataset })).toMatchObject({ damaged: [], keyConflicts: [] });
    expect(to.files).toEqual(from.files);
  });

  it("does not pass for complete without dataset.cbor", async () => {
    const [from, to] = [memoryStore(), memoryStore()];
    const a = await openDevice(from, SCHEMA, DDL);
    a.at(1, "INSERT INTO notes VALUES ('n', 'text', 0)");
    await a.engine.sync();
    const marker = `deaddrop/v1/${dataset}/dataset.cbor`;
    const syncing: BlobStore = { ...from, async get(key) { return key === marker ? undefined : from.get(key); } };
    expect((await copyDataset({ from: syncing, to, dataset })).damaged).toEqual([marker]);
    expect((await copyDataset({ from, to, dataset })).damaged).toEqual([]);
    expect(to.files).toEqual(from.files);
  });

  it("loses nothing when devices switch one by one while others still write to the old storage", async () => {
    let broughtOver = 0;
    for (let seed = 1; seed <= 60; seed += 1) {
      const rng = new Prng(seed);
      const [from, to] = [memoryStore(), memoryStore()];
      let now = 1_000_000;
      const options: Partial<SyncOptions> = { checkpointEvery: 3, snapshotEvery: 6, compactAfterMs: 5_000, clock: { now: () => now } };
      const devices: { device: Device; switched: boolean }[] = [];
      for (let index = 0; index < 3; index += 1) devices.push({ device: await openDevice(from, SCHEMA, DDL, options), switched: false });
      // In half the runs one device never switches: only the last copy can bring over what it wrote.
      const left = seed % 2 === 0 ? devices[2] : undefined;
      const texts: string[] = [];
      let copied = false;
      const slow: BlobStore = { ...from, async get(key) { for (let turn = rng.int(0, 40); turn > 0; turn -= 1) await Promise.resolve(); return from.get(key); } };
      const act = async () => {
        const chosen = rng.pick(devices);
        now += 1_000;
        const text = `text ${texts.length}`;
        const id = `k${rng.int(0, 2)}`;
        const exists = chosen.device.rows(`SELECT 1 FROM notes WHERE id = '${id}'`).length > 0;
        // New notes only, so that every text must survive as a value or a conflict.
        if (!exists) {
          texts.push(text);
          chosen.device.at(now / 1000 - 1_000, `INSERT INTO notes VALUES ('${id}', '${text}', 1)`);
        } else {
          chosen.device.at(now / 1000 - 1_000, `UPDATE notes SET opened = opened + 1 WHERE id = '${id}'`);
        }
        if (rng.chance(0.8)) await chosen.device.engine.sync();
        if (copied && !chosen.switched && chosen !== left && rng.chance(0.3)) {
          chosen.device = await moveTo(chosen.device, to, options);
          chosen.switched = true;
        }
      };
      for (let step = 0; step < 15; step += 1) await act();
      const copying = copyDataset({ from: slow, to, dataset });
      for (let step = 0; step < 6; step += 1) await act();
      await copying;
      copied = true;
      for (let step = 0; step < 15; step += 1) await act();
      for (const one of devices) if (!one.switched && one !== left) one.device = await moveTo(one.device, to, options);
      if (left) {
        texts.push("written last");
        left.device.at(now / 1000, "INSERT INTO notes VALUES ('last', 'written last', 1)");
        await left.device.engine.sync();
      }
      const last = await copyDataset({ from, to, dataset });
      expect(last).toMatchObject({ damaged: [], unconfirmed: [] });
      broughtOver += last.copied;

      const newcomer = await openDevice(to, SCHEMA, DDL, options);
      const all = [...devices.filter((one) => one !== left).map((one) => one.device), newcomer];
      for (let round = 0; round < 2; round += 1) await settle(...all);
      const expected = await state(newcomer);
      for (const device of all) expect(await state(device), `seed ${seed}`).toEqual(expected);
      const shown = JSON.stringify(expected);
      for (const text of texts) expect(shown.includes(`${text}"`), `seed ${seed}: ${text}`).toBe(true);
    }
    expect(broughtOver).toBeGreaterThan(60);
  });
});

