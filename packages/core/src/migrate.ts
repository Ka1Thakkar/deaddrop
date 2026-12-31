/** Moving a dataset to other storage: its files keep their names, so devices carry on where they were. */

import { compareBytes } from "./cbor.ts";
import { DeaddropError } from "./errors.ts";
import { forEachLimit, parseKey } from "./files.ts";
import { datasetMarkerKey, datasetRoot, parseDatasetMarker, parseKeyFile } from "./keys.ts";
import type { BlobStore } from "./ports.ts";
import { decodeSegment, sealingKeyId } from "./segment.ts";

export interface CopyDatasetOptions {
  readonly from: BlobStore;
  readonly to: BlobStore;
  readonly dataset: string;
  /** Called after each file, with the files done and the files known so far. */
  readonly onProgress?: (done: number, total: number) => void;
}

export interface CopyReport {
  /** Files written to the new storage. */
  readonly copied: number;
  readonly copiedBytes: number;
  /** Files the new storage already held. */
  readonly alreadyThere: number;
  /**
   * Files that could not be read whole, so were not copied. A folder that is
   * still being synced has them for a while: run the copy again later.
   */
  readonly damaged: readonly string[];
  /** Files written that the new storage does not return yet. */
  readonly unconfirmed: readonly string[];
  /**
   * Key files that hold the same key in both storages, but not the same
   * passphrase or recovery code. The new storage's own file was kept, so a
   * passphrase changed in the old storage does not work in the new one.
   */
  readonly keptKeyFiles: readonly string[];
  /**
   * Key files that hold a different key in each storage: the key was rotated
   * in both. The new storage's own file was kept.
   */
  readonly keyConflicts: readonly string[];
  /**
   * Files not copied, because they are sealed with the old storage's key of
   * such a conflict, which nobody can unlock in the new storage. A device
   * writes its own again when it opens the new storage with that one's keys.
   */
  readonly lockedOut: readonly string[];
}

const CONCURRENCY = 4;
/** Listings taken at most, while devices keep changing the old storage. */
const MAX_PASSES = 5;

/**
 * Copy a dataset to other storage. The old storage is not changed, and no key
 * is needed for an encrypted dataset. To move every device:
 *
 * 1. Copy, then open each device's database with the new store.
 * 2. Copy again once the last device has switched, to bring over what devices
 *    wrote to the old storage in the meantime.
 *
 * Do not rotate keys or change the passphrase between the two: the new
 * storage keeps its own key files.
 *
 * Copying again, also after a failure, only adds what is missing. Refuses with
 * `DEADDROP_DATASET_EXISTS` when the new storage holds an unrelated dataset of the
 * same name, or `DEADDROP_KEY_MISMATCH` when only its key files show that.
 */
export async function copyDataset(options: CopyDatasetOptions): Promise<CopyReport> {
  const { from, to, dataset } = options;
  const root = `${datasetRoot(dataset)}/`;
  const markerKey = datasetMarkerKey(dataset);
  const siteOf = (key: string) => parseKey(`${root}sites/`, key)?.site;
  const keyIdOf = (key: string) => parseKeyFileKey(root, key);
  const belongs = (key: string) => siteOf(key) !== undefined || keyIdOf(key) !== undefined;

  const first = (await from.list(root)).filter(belongs);
  // One that is cut short counts as missing, here and in the new storage.
  const readMarker = async (store: BlobStore) => {
    const bytes = await store.get(markerKey);
    return bytes && isMarker(bytes, dataset) ? bytes : undefined;
  };
  let marker = await readMarker(from);
  if (first.length === 0 && !marker && !(await from.get(markerKey))) throw new DeaddropError("DEADDROP_DATASET", `There is no dataset ${dataset} in the old storage`);

  const existing = new Set((await to.list(root)).filter(belongs));
  await refuseUnrelated();

  let copied = 0;
  let copiedBytes = 0;
  let alreadyThere = 0;
  let done = 0;
  const handled = new Set<string>();
  const damaged: string[] = [];
  /** Listed, but not there when read: deleted by its device since, or not readable yet. */
  const missing = new Set<string>();
  const unconfirmed = new Map<string, Uint8Array>();
  const keptKeyFiles: string[] = [];
  const keyConflicts: string[] = [];
  const lockedOut: string[] = [];

  let listed = first;
  for (let pass = 1; ; pass += 1) {
    const found = listed.filter((key) => !handled.has(key));
    const total = done + found.length;
    // Keys first: a device can then open every sealed file it finds.
    for (const keys of [found.filter((key) => keyIdOf(key) !== undefined), found.filter((key) => siteOf(key) !== undefined)]) {
      await forEachLimit(keys, CONCURRENCY, async (key) => {
        await copy(key);
        done += 1;
        options.onProgress?.(done, total);
      });
    }
    // Devices may have written files since the listing, or replaced some by a
    // checkpoint that only a new listing shows.
    if (found.length === 0 || pass === MAX_PASSES) break;
    listed = (await from.list(root)).filter(belongs);
    const present = new Set(listed);
    for (const key of missing) if (!present.has(key)) missing.delete(key);
  }

  // Last, so that a copy that was cut short does not look like a dataset.
  if (!(await readMarker(to))) {
    marker ??= await readMarker(from);
    if (marker) await write(markerKey, marker);
    else missing.add(markerKey);
  }
  for (const [key, bytes] of unconfirmed) if (await holds(key, bytes)) unconfirmed.delete(key);
  return { copied, copiedBytes, alreadyThere, damaged: [...damaged, ...missing].sort(), unconfirmed: [...unconfirmed.keys()].sort(), keptKeyFiles: keptKeyFiles.sort(), keyConflicts: keyConflicts.sort(), lockedOut: lockedOut.sort() };

  async function refuseUnrelated(): Promise<void> {
    const info = marker && parseDatasetMarker(marker, dataset);
    const theirMarker = await readMarker(to);
    const theirs = theirMarker && parseDatasetMarker(theirMarker, dataset);
    if (info && theirs && info.encrypted !== theirs.encrypted) {
      throw new DeaddropError("DEADDROP_ENCRYPTION_MISMATCH", `The new storage already has a dataset ${dataset}, and only one of the two is encrypted`);
    }
    const sites = new Set(first.map(siteOf));
    const theirSites = [...existing].map(siteOf).filter((site) => site !== undefined);
    if (theirSites.length > 0 && !theirSites.some((site) => sites.has(site))) {
      throw new DeaddropError("DEADDROP_DATASET_EXISTS", `The new storage already has another dataset named ${dataset}`);
    }
    // A device that wrote to both storages, or a key in both, shows that they are one dataset.
    if (theirSites.length > 0) return;
    let conflict: string | undefined;
    for (const key of first) {
      const keyId = keyIdOf(key);
      if (keyId === undefined) continue;
      const [ours, theirs] = [await from.get(key), await to.get(key)];
      if (!ours || !theirs || !isKeyFile(keyId, ours) || !isKeyFile(keyId, theirs)) continue;
      if (isSameKey(keyId, theirs, ours)) return;
      conflict = key;
    }
    if (conflict) throw new DeaddropError("DEADDROP_KEY_MISMATCH", `The new storage holds a different key in ${conflict}`);
  }

  async function copy(key: string): Promise<void> {
    const bytes = await from.get(key);
    if (!bytes) {
      // Tried again if the next listing still has it.
      missing.add(key);
      return;
    }
    missing.delete(key);
    handled.add(key);
    const keyId = keyIdOf(key);
    if (keyId === undefined ? !isIntact(key, bytes) : !isKeyFile(keyId, bytes)) {
      damaged.push(key);
      return;
    }
    const sealedWith = keyId === undefined ? sealingKeyId(bytes) : undefined;
    if (sealedWith !== undefined && keyConflicts.includes(`${root}keys/${sealedWith}.cbor`)) {
      lockedOut.push(key);
      return;
    }
    // A listing may lag. That only costs a write for most files, which never
    // change, but a key file must not replace a newer one.
    if (keyId !== undefined || existing.has(key)) {
      const theirs = await to.get(key);
      const same = theirs !== undefined && compareBytes(theirs, bytes) === 0;
      if (same || (theirs && keyId !== undefined && isKeyFile(keyId, theirs))) {
        if (!same) (isSameKey(keyId!, theirs, bytes) ? keptKeyFiles : keyConflicts).push(key);
        alreadyThere += 1;
        return;
      }
    }
    await write(key, bytes);
    copied += 1;
    copiedBytes += bytes.length;
  }

  async function write(key: string, bytes: Uint8Array): Promise<void> {
    await to.put(key, bytes);
    if (!(await holds(key, bytes))) unconfirmed.set(key, bytes);
  }

  async function holds(key: string, bytes: Uint8Array): Promise<boolean> {
    const read = await to.get(key);
    return read !== undefined && compareBytes(read, bytes) === 0;
  }

  /** By its checksum, which needs no key. */
  function isIntact(key: string, bytes: Uint8Array): boolean {
    const { site, name } = parseKey(`${root}sites/`, key)!;
    try {
      decodeSegment(bytes, { dataset, site, name });
      return true;
    } catch (error) {
      if (!(error instanceof DeaddropError) || error.code === "DEADDROP_FORMAT_TOO_NEW") throw error;
      return error.code === "DEADDROP_KEY_REQUIRED";
    }
  }
}

function parseKeyFileKey(root: string, key: string): string | undefined {
  return key.startsWith(`${root}keys/`) ? /^([A-Za-z0-9_-]{1,32})\.cbor$/.exec(key.slice(`${root}keys/`.length))?.[1] : undefined;
}

function isMarker(bytes: Uint8Array, dataset: string): boolean {
  try {
    parseDatasetMarker(bytes, dataset);
    return true;
  } catch (error) {
    if (!(error instanceof DeaddropError) || error.code === "DEADDROP_FORMAT_TOO_NEW") throw error;
    return false;
  }
}

function isKeyFile(keyId: string, bytes: Uint8Array): boolean {
  try {
    parseKeyFile(bytes, keyId);
    return true;
  } catch (error) {
    if (!(error instanceof DeaddropError)) throw error;
    return false;
  }
}

/** Whether two key files hold the same key, whatever passphrase each is under. */
function isSameKey(keyId: string, a: Uint8Array, b: Uint8Array): boolean {
  return compareBytes(parseKeyFile(a, keyId).check, parseKeyFile(b, keyId).check) === 0;
}

/** The datasets that have files in `store`. */
export async function listDatasets(store: BlobStore): Promise<string[]> {
  const names = (await store.list("deaddrop/v1/")).map((key) => {
    const name = /^deaddrop\/v1\/([A-Za-z0-9_-]{1,64})\//.exec(key)?.[1];
    if (name === undefined) return undefined;
    const root = `${datasetRoot(name)}/`;
    // A folder left behind may still hold other files.
    return key === datasetMarkerKey(name) || parseKeyFileKey(root, key) !== undefined || parseKey(`${root}sites/`, key) ? name : undefined;
  });
  return [...new Set(names.filter((name) => name !== undefined))].sort();
}
