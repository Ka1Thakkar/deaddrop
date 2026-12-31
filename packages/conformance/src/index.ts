/**
 * The contract every `BlobStore` must meet, as one Vitest suite that an
 * adapter runs against its own backend:
 *
 *     describeBlobStore("s3 on MinIO", async () => ({ store, cleanup }));
 *
 * Each test works under its own random prefix, so the suite can share a
 * bucket or folder with other data. Stores that show new objects late pass
 * `settleMs`: reads and listings are then retried until they match or the
 * time runs out. deaddrop tolerates such stores, but the contract still
 * requires that a write becomes visible eventually.
 */

import { afterAll, describe, expect, it } from "vitest";
import type { BlobStore } from "@deaddrop-sync/core";

export { describeSqlDriver, type DriverTarget } from "./driver.ts";

export interface ConformanceTarget {
  readonly store: BlobStore;
  /** Remove anything the suite left behind. */
  readonly cleanup?: () => Promise<void>;
}

export interface ConformanceOptions {
  /** How long a write may take to become visible. Default 0. */
  readonly settleMs?: number;
  /** Keys written for the pagination test. Default 1,100, past S3's 1,000-key pages. */
  readonly manyKeys?: number;
}

/** A store that keeps everything in memory: the reference the suite is checked against. */
export function memoryStore(): BlobStore {
  const objects = new Map<string, Uint8Array>();
  return {
    async put(key, bytes) { objects.set(key, bytes.slice()); },
    async get(key) { return objects.get(key)?.slice(); },
    async list(prefix) { return [...objects.keys()].filter((key) => key.startsWith(prefix)); },
    async delete(key) { objects.delete(key); },
  };
}

export function describeBlobStore(
  name: string,
  target: () => Promise<ConformanceTarget> | ConformanceTarget,
  options: ConformanceOptions = {},
): void {
  const settleMs = options.settleMs ?? 0;
  const manyKeys = options.manyKeys ?? 1_100;

  describe(`BlobStore conformance: ${name}`, () => {
    let opened: Promise<ConformanceTarget> | undefined;
    const open = () => (opened ??= Promise.resolve(target()));
    afterAll(async () => {
      if (opened) await (await opened).cleanup?.();
    });

    /** A fresh prefix per test, and the store. */
    const setup = async () => ({ store: (await open()).store, root: `conformance/${crypto.randomUUID()}` });

    /** Retry `read` until `check` passes or `settleMs` runs out, then assert once more. */
    async function eventually<T>(read: () => Promise<T>, check: (value: T) => void): Promise<void> {
      const deadline = Date.now() + settleMs;
      for (;;) {
        const value = await read();
        try {
          check(value);
          return;
        } catch (error) {
          if (Date.now() >= deadline) throw error;
          await new Promise((resolve) => setTimeout(resolve, Math.min(250, settleMs)));
        }
      }
    }
    const sorted = (keys: string[]) => [...keys].sort();

    it("returns undefined for a key that was never written", async () => {
      const { store, root } = await setup();
      expect(await store.get(`${root}/missing.seg`)).toBeUndefined();
    });

    it("returns exactly the bytes written, for every byte value and for large objects", async () => {
      const { store, root } = await setup();
      const every = Uint8Array.from({ length: 256 }, (_, index) => index);
      const large = new Uint8Array(3 * 1024 * 1024 + 7);
      for (let index = 0; index < large.length; index += 1) large[index] = (index * 31 + 7) & 0xff;
      await store.put(`${root}/every.seg`, every);
      await store.put(`${root}/large.seg`, large);
      await eventually(() => store.get(`${root}/every.seg`), (bytes) => expect(bytes).toEqual(every));
      // Compare digests: a deep equality over megabytes takes seconds.
      const digest = async (bytes: Uint8Array | undefined) =>
        bytes && Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))).join(",");
      const expected = await digest(large);
      await eventually(async () => digest(await store.get(`${root}/large.seg`)), (actual) => expect(actual).toBe(expected));
    });

    it("replaces an object that is written again", async () => {
      const { store, root } = await setup();
      await store.put(`${root}/dataset.cbor`, new Uint8Array([1]));
      await store.put(`${root}/dataset.cbor`, new Uint8Array([2, 2]));
      await eventually(() => store.get(`${root}/dataset.cbor`), (bytes) => expect(bytes).toEqual(new Uint8Array([2, 2])));
    });

    it("lists every key under a prefix, at any depth, as full keys, and nothing beside it", async () => {
      const { store, root } = await setup();
      const inside = [`${root}/a/x.seg`, `${root}/a/y/z.seg`, `${root}/a/y/deeper/w.ckpt`];
      for (const key of [...inside, `${root}/ab/sibling.seg`, `${root}/a.seg`]) await store.put(key, new Uint8Array([1]));
      await eventually(() => store.list(`${root}/a/`), (keys) => expect(sorted(keys)).toEqual(sorted(inside)));
    });

    it("lists nothing for a prefix that holds nothing", async () => {
      const { store, root } = await setup();
      expect(await store.list(`${root}/empty/`)).toEqual([]);
    });

    it("deletes an object, and deleting one that does not exist succeeds", async () => {
      const { store, root } = await setup();
      await store.put(`${root}/s/gone.seg`, new Uint8Array([1]));
      await store.put(`${root}/s/kept.seg`, new Uint8Array([2]));
      await eventually(() => store.list(`${root}/s/`), (keys) => expect(keys).toHaveLength(2));
      await store.delete(`${root}/s/gone.seg`);
      await store.delete(`${root}/s/gone.seg`);
      await store.delete(`${root}/s/never-written.seg`);
      await eventually(() => store.get(`${root}/s/gone.seg`), (bytes) => expect(bytes).toBeUndefined());
      await eventually(() => store.list(`${root}/s/`), (keys) => expect(keys).toEqual([`${root}/s/kept.seg`]));
    });

    it("keeps names that sync clients and people create, byte for byte", async () => {
      const { store, root } = await setup();
      const names = ["000000000001-0123456789abcdef (conflicted copy).seg", "café.seg", "a+b=c&d.seg", "100%25.seg", "~tilde.seg"];
      for (const [index, name] of names.entries()) await store.put(`${root}/n/${name}`, new Uint8Array([index]));
      await eventually(() => store.list(`${root}/n/`), (keys) => expect(sorted(keys)).toEqual(sorted(names.map((name) => `${root}/n/${name}`))));
      for (const [index, name] of names.entries()) {
        await eventually(() => store.get(`${root}/n/${name}`), (bytes) => expect(bytes).toEqual(new Uint8Array([index])));
      }
    });

    it("lists more keys than one page of a paginated listing holds", async () => {
      const { store, root } = await setup();
      const keys = Array.from({ length: manyKeys }, (_, index) => `${root}/many/${String(index).padStart(12, "0")}-0000000000000000.seg`);
      for (let offset = 0; offset < keys.length; offset += 50) {
        await Promise.all(keys.slice(offset, offset + 50).map((key) => store.put(key, new Uint8Array([1]))));
      }
      await eventually(() => store.list(`${root}/many/`), (listed) => expect(sorted(listed)).toEqual(keys));
    });

    it("lands every one of many concurrent writes", async () => {
      const { store, root } = await setup();
      const keys = Array.from({ length: 32 }, (_, index) => `${root}/c/${index}.seg`);
      await Promise.all(keys.map((key, index) => store.put(key, new Uint8Array([index]))));
      await eventually(() => store.list(`${root}/c/`), (listed) => expect(sorted(listed)).toEqual(sorted(keys)));
    });
  });
}
