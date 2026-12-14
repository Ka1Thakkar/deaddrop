import { ByobError } from "./errors.ts";
import { inspectDataset } from "./keys.ts";
import type { BlobStore, Random } from "./ports.ts";

export interface ValidateTargetOptions {
  readonly store: BlobStore;
  readonly random: Random;
  /** Also report whether this dataset exists, and how it is set up. */
  readonly dataset?: string;
}

export interface TargetReport {
  /** A read straight after a write returned it. byob-sync copes when this is false. */
  readonly readAfterWrite: boolean;
  /** A listing straight after a write included it. byob-sync copes when this is false. */
  readonly listAfterWrite: boolean;
  /** A read straight after a delete found nothing. */
  readonly deleteVisible: boolean;
  readonly dataset?: { readonly exists: false } | { readonly exists: true; readonly encrypted: boolean; readonly keyIds: readonly string[] };
}

/**
 * Check a storage target before using it, for a setup screen: write a probe
 * file, read it, list it and delete it. Fails with a coded error when
 * storage cannot work at all (`BYOB_AUTH`, `BYOB_UNREACHABLE`,
 * `BYOB_STORAGE`, or for an existing dataset `BYOB_FORMAT_TOO_NEW` and
 * `BYOB_FORMAT`). Reports, rather than fails on, storage that only shows
 * changes late. The probe lives at `byob/probe/`, which readers ignore.
 */
export async function validateTarget(options: ValidateTargetOptions): Promise<TargetReport> {
  const { store, random } = options;
  const id = Array.from(random.bytes(16), (byte) => byte.toString(16).padStart(2, "0")).join("");
  const key = `byob/probe/${id}.probe`;
  const bytes = random.bytes(64);
  return coded(async () => {
    await store.put(key, bytes);
    let report: TargetReport;
    try {
      const read = await store.get(key);
      if (read !== undefined && !sameBytes(read, bytes)) {
        throw new ByobError("BYOB_STORAGE", "Storage returned different bytes than were written");
      }
      const listed = (await store.list("byob/probe/")).includes(key);
      report = { readAfterWrite: read !== undefined, listAfterWrite: listed, deleteVisible: false };
    } finally {
      await store.delete(key);
    }
    report = { ...report, deleteVisible: (await store.get(key)) === undefined };
    if (options.dataset === undefined) return report;
    const info = await inspectDataset(store, options.dataset);
    return { ...report, dataset: info ? { exists: true, encrypted: info.encrypted, keyIds: info.keyIds } : { exists: false } };
  });
}

/** Keep coded errors; code anything else a store throws as BYOB_STORAGE. */
async function coded<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    if (error instanceof ByobError) throw error;
    throw new ByobError("BYOB_STORAGE", `Storage failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((byte, index) => byte === b[index]);
}
