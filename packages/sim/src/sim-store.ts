/**
 * Simulated dumb storage with the faults deaddrop must survive:
 *
 * - each observer sees a new object only after its own random delay, in
 *   `list` and `get` alike (eventual consistency, slow folder sync);
 * - `list` sometimes misses objects that are already visible;
 * - some objects are first visible truncated, as a sync client copying a
 *   file would show it;
 * - stray files appear beside real ones ("conflicted copy", OS junk);
 * - any operation may fail transiently, and a `put` may land and then fail,
 *   which looks to the writer like a crash right after the write;
 * - storage may roll back, losing every object written after some moment,
 *   as a provider restoring a backup would.
 *
 * Faults are only ever injected as `SimFault`, so any other error a test sees
 * is a real bug.
 */

import type { BlobStore } from "@deaddrop-sync/core";
import type { Prng } from "./prng.ts";

export class SimFault extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SimFault";
  }
}

export interface FaultRates {
  readonly maxVisibilityDelayMs: number;
  readonly truncatedChance: number;
  readonly maxTruncatedWindowMs: number;
  readonly listMissChance: number;
  readonly strayFileChance: number;
  readonly transientChance: number;
  readonly crashAfterPutChance: number;
}

export const DEFAULT_FAULTS: FaultRates = {
  maxVisibilityDelayMs: 2_000,
  truncatedChance: 0.2,
  maxTruncatedWindowMs: 1_000,
  listMissChance: 0.1,
  strayFileChance: 0.1,
  transientChance: 0.03,
  crashAfterPutChance: 0.05,
};

export const NO_FAULTS: FaultRates = {
  maxVisibilityDelayMs: 0,
  truncatedChance: 0,
  maxTruncatedWindowMs: 0,
  listMissChance: 0,
  strayFileChance: 0,
  transientChance: 0,
  crashAfterPutChance: 0,
};

interface StoredObject {
  readonly bytes: Uint8Array;
  readonly writer: string;
  readonly writtenAt: number;
  readonly truncatedFor: number;
  readonly visibleAt: Map<string, number>;
}

export class SimStore {
  readonly #objects = new Map<string, StoredObject>();
  /** Every file devices ever wrote, also those deleted since. */
  readonly history = new Map<string, Uint8Array>();
  /** Keys whose put landed but reported failure to the writer. */
  readonly landedButFailed = new Set<string>();
  /** The names of every segment that ever landed, by site and seq. A site that writes alone never uses a seq twice. */
  readonly segmentNames = new Map<string, Set<string>>();
  readonly #rng: Prng;
  readonly #now: () => number;
  faults: FaultRates = DEFAULT_FAULTS;

  constructor(rng: Prng, now: () => number) {
    this.#rng = rng;
    this.#now = now;
  }

  /** Every object ever written, for invariant checks; bypasses visibility. */
  allObjects(): ReadonlyMap<string, Uint8Array> {
    return new Map([...this.#objects].map(([key, object]) => [key, object.bytes]));
  }

  /** The longest any object can take to become fully visible under the current faults. */
  settleTimeMs(): number {
    return this.faults.maxVisibilityDelayMs + this.faults.maxTruncatedWindowMs + 1;
  }

  /** The store as one device sees it. `isOnline` is checked on every call. */
  view(observer: string, isOnline: () => boolean): BlobStore {
    const guard = (operation: string) => {
      if (!isOnline()) throw new SimFault(`${observer} is offline (${operation})`);
      if (this.#rng.chance(this.faults.transientChance)) throw new SimFault(`transient ${operation} failure`);
    };
    return {
      put: async (key, bytes) => {
        guard("put");
        const [, slot] = /^(.*\/seg\/\d+)-[^/]*\.seg$/.exec(key) ?? [];
        if (slot) this.segmentNames.set(slot, (this.segmentNames.get(slot) ?? new Set()).add(key));
        this.#write(key, bytes.slice(), observer);
        this.history.set(key, bytes.slice());
        if (this.#rng.chance(this.faults.strayFileChance)) {
          // A stray file sits beside the real one and never replaces it.
          const stray = this.#rng.chance(0.5) && key.endsWith(".seg")
            ? key.replace(/\.seg$/, " (conflicted copy).seg")
            : key.replace(/[^/]+$/, ".DS_Store");
          this.#write(stray, this.#rng.bytes(this.#rng.int(0, 64)), observer);
        }
        if (this.#rng.chance(this.faults.crashAfterPutChance)) {
          this.landedButFailed.add(key);
          throw new SimFault("crashed after put");
        }
      },
      get: async (key) => {
        guard("get");
        const object = this.#objects.get(key);
        if (!object) return undefined;
        const visibleAt = this.#visibleAt(object, observer);
        const now = this.#now();
        if (now < visibleAt) return undefined;
        if (now < visibleAt + object.truncatedFor) {
          return object.bytes.slice(0, this.#rng.int(0, Math.max(0, object.bytes.length - 1)));
        }
        return object.bytes.slice();
      },
      list: async (prefix) => {
        guard("list");
        const now = this.#now();
        const keys: string[] = [];
        for (const [key, object] of this.#objects) {
          if (!key.startsWith(prefix) || now < this.#visibleAt(object, observer)) continue;
          if (this.#rng.chance(this.faults.listMissChance)) continue;
          keys.push(key);
        }
        return keys;
      },
      delete: async (key) => {
        guard("delete");
        this.#objects.delete(key);
      },
    };
  }

  /** Whether the object at `key` was written at or after `since`. */
  writtenSince(key: string, since: number): boolean {
    const object = this.#objects.get(key);
    return object !== undefined && object.writtenAt >= since;
  }

  /** Lose every object under `prefix` written at or after `since`; returns their keys. */
  rollBack(prefix: string, since: number): string[] {
    const lost = [...this.#objects].filter(([key, object]) => key.startsWith(prefix) && object.writtenAt >= since).map(([key]) => key);
    for (const key of lost) this.#objects.delete(key);
    return lost;
  }

  /** Storage itself writes an object (a hostile or buggy provider), subject to the usual visibility faults. */
  inject(key: string, bytes: Uint8Array): void {
    this.#write(key, bytes.slice(), "storage");
  }

  #write(key: string, bytes: Uint8Array, writer: string): void {
    const truncatedFor = this.#rng.chance(this.faults.truncatedChance)
      ? this.#rng.int(1, Math.max(1, this.faults.maxTruncatedWindowMs))
      : 0;
    this.#objects.set(key, { bytes, writer, writtenAt: this.#now(), truncatedFor, visibleAt: new Map() });
  }

  #visibleAt(object: StoredObject, observer: string): number {
    if (observer === object.writer) return object.writtenAt;
    let at = object.visibleAt.get(observer);
    if (at === undefined) {
      at = object.writtenAt + this.#rng.int(0, this.faults.maxVisibilityDelayMs);
      object.visibleAt.set(observer, at);
    }
    return at;
  }
}
