/**
 * Dataset setup and key management.
 *
 * `dataset.cbor` records whether a dataset is encrypted. Each dataset key has
 * a file `keys/<keyId>.cbor` holding the key wrapped twice, once under a
 * passphrase (Argon2id) and once under a recovery code (HKDF of 20 random
 * bytes), plus a short key check so a device holding a wrong raw key finds
 * out before it writes. Storage never sees a key in the clear.
 *
 * Revoking a device means rotating to a new key (and changing the storage
 * credentials): new keys are never wrapped under old ones, so a revoked
 * device cannot unwrap them.
 */

import { xchacha20poly1305 } from "@noble/ciphers/chacha.js";
import { argon2idAsync } from "@noble/hashes/argon2.js";
import { hkdf } from "@noble/hashes/hkdf.js";
import { hmac } from "@noble/hashes/hmac.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { utf8ToBytes } from "@noble/hashes/utils.js";
import { compareBytes, decodeCbor, encodeCbor, type CborValue } from "./cbor.ts";
import { KEY_LENGTH, NONCE_LENGTH, validateKeyring, type Keyring } from "./crypto.ts";
import { DeaddropError } from "./errors.ts";
import type { BlobStore, Random } from "./ports.ts";
import { BASE_FORMAT_VERSION, FORMAT_VERSION } from "./segment.ts";

/** Argon2id cost: memory in KiB, iterations, parallelism. */
export interface KdfParams {
  readonly m: number;
  readonly t: number;
  readonly p: number;
}

/** OWASP's Argon2id baseline (19 MiB, 2 passes). */
export const DEFAULT_KDF: KdfParams = { m: 19_456, t: 2, p: 1 };
/** Storage supplies the parameters, so cap them: a hostile file must not exhaust memory or time. */
const MAX_KDF: KdfParams = { m: 1_048_576, t: 16, p: 16 };
const SALT_LENGTH = 16;
const RECOVERY_BYTES = 20;
const CHECK_LENGTH = 16;
const MAX_FILE_BYTES = 64 * 1024;
const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

export interface DatasetInfo {
  readonly encrypted: boolean;
  /** Set once the dataset forgets deletions: see `enableForgetting`. */
  readonly forgetting?: Forgetting;
}

/** How a dataset forgets deletions, the same for every device. Times in ms. */
export interface Forgetting {
  /** A device that has not completed a sync for this long starts again from storage. */
  readonly expireAfterMs: number;
  /** The longest that storage takes to show a file to every device, plus how far apart their clocks may be. */
  readonly delayMs: number;
  /** When it was turned on. */
  readonly since: number;
}

export function datasetRoot(dataset: string): string {
  return `deaddrop/v1/${dataset}`;
}

export function datasetMarkerKey(dataset: string): string {
  return `${datasetRoot(dataset)}/dataset.cbor`;
}

export function datasetMarkerBytes(dataset: string, info: DatasetInfo): Uint8Array {
  const { encrypted, forgetting } = info;
  // Apps that only know format 1 refuse to write to a dataset that forgets.
  if (!forgetting) return encodeCbor({ dataset, encrypted, format: BigInt(BASE_FORMAT_VERSION) });
  const times = { delay: BigInt(forgetting.delayMs), expire: BigInt(forgetting.expireAfterMs), since: BigInt(forgetting.since) };
  return encodeCbor({ dataset, encrypted, forget: times, format: BigInt(FORMAT_VERSION) });
}

/**
 * Parse `dataset.cbor`. A marker from before encryption existed has no
 * `encrypted` field and means plaintext.
 */
export function parseDatasetMarker(bytes: Uint8Array, dataset: string): DatasetInfo {
  const value = decodeLimited(bytes, "dataset.cbor");
  if (!isRecord(value) || value["dataset"] !== dataset || typeof value["format"] !== "bigint") {
    throw new DeaddropError("DEADDROP_FORMAT", "dataset.cbor is malformed");
  }
  if (value["format"] > BigInt(FORMAT_VERSION)) throw new DeaddropError("DEADDROP_FORMAT_TOO_NEW", "Dataset format is newer than this build");
  const encrypted = value["encrypted"] ?? false;
  if (typeof encrypted !== "boolean") throw new DeaddropError("DEADDROP_FORMAT", "dataset.cbor is malformed");
  const forgetting = value["forget"];
  if (forgetting === undefined) return { encrypted };
  const time = (name: string) => {
    const field = isRecord(forgetting) ? forgetting[name] : undefined;
    if (typeof field !== "bigint" || field < 1n || field > BigInt(Number.MAX_SAFE_INTEGER)) throw new DeaddropError("DEADDROP_FORMAT", "dataset.cbor is malformed");
    return Number(field);
  };
  return { encrypted, forgetting: { expireAfterMs: time("expire"), delayMs: time("delay"), since: time("since") } };
}

/** What storage says about a dataset, or `undefined` if it does not exist (or is not visible yet). */
export async function inspectDataset(store: BlobStore, dataset: string): Promise<(DatasetInfo & { readonly keyIds: readonly string[] }) | undefined> {
  const marker = await store.get(datasetMarkerKey(dataset));
  if (!marker) return undefined;
  const info = parseDatasetMarker(marker, dataset);
  return { ...info, keyIds: await listKeyIds(store, dataset) };
}

export interface CreateDatasetOptions {
  readonly store: BlobStore;
  readonly dataset: string;
  readonly random: Random;
  /** Encrypt the dataset under a new key wrapped by this passphrase. Omit for plaintext. */
  readonly passphrase?: string;
  readonly kdf?: KdfParams;
}

export interface CreatedDataset {
  readonly keyring?: Keyring;
  /** Show this to the user once; it unlocks the key if the passphrase is lost. */
  readonly recoveryCode?: string;
}

/**
 * Create a dataset. Run this on one device; the others join by unlocking.
 * Storage has no compare-and-swap, so two devices creating the same dataset
 * at the same moment can still race. The check here catches the usual case.
 */
export async function createDataset(options: CreateDatasetOptions): Promise<CreatedDataset> {
  const { store, dataset, random } = options;
  if (await store.get(datasetMarkerKey(dataset))) throw new DeaddropError("DEADDROP_DATASET_EXISTS", `Dataset ${dataset} already exists`);
  // Not for key files alone: creating a dataset may have stopped after writing one.
  if ((await store.list(`${datasetRoot(dataset)}/sites/`)).length > 0) {
    throw new DeaddropError("DEADDROP_DATASET_EXISTS", `Dataset ${dataset} has files but no dataset.cbor yet: a copy or a sync has not finished`);
  }
  if (options.passphrase === undefined) {
    await store.put(datasetMarkerKey(dataset), datasetMarkerBytes(dataset, { encrypted: false }));
    return {};
  }
  const key = random.bytes(KEY_LENGTH);
  const recoveryCode = await writeKeyFile(options, "k1", 1, key, options.passphrase);
  // The key file goes first, so a visible marker implies the key exists.
  await store.put(datasetMarkerKey(dataset), datasetMarkerBytes(dataset, { encrypted: true }));
  return { keyring: { current: "k1", keys: { k1: key } }, recoveryCode };
}

/** Unwrap every dataset key the passphrase opens. The newest becomes current. */
export function unlockWithPassphrase(store: BlobStore, dataset: string, passphrase: string): Promise<Keyring> {
  return unlock(store, dataset, { kind: "passphrase", secret: passphrase });
}

/** Unwrap every dataset key the recovery code opens (normally one). */
export function unlockWithRecoveryCode(store: BlobStore, dataset: string, recoveryCode: string): Promise<Keyring> {
  return unlock(store, dataset, { kind: "recovery", secret: recoveryCode });
}

export interface RotateKeyOptions {
  readonly store: BlobStore;
  readonly dataset: string;
  readonly random: Random;
  /** The keyring to extend; the old keys stay so old segments remain readable. */
  readonly keyring: Keyring;
  readonly passphrase: string;
  readonly kdf?: KdfParams;
}

/** Add a new current key, wrapped under `passphrase` and a new recovery code. */
export async function rotateKey(options: RotateKeyOptions): Promise<{ readonly keyring: Keyring; readonly recoveryCode: string }> {
  validateKeyring(options.keyring);
  const files = await readKeyFiles(options.store, options.dataset);
  const created = Math.max(0, ...files.map((file) => file.created)) + 1;
  let keyId = `k${created}`;
  for (let suffix = 2; Object.hasOwn(options.keyring.keys, keyId) || files.some((file) => file.keyId === keyId); suffix += 1) {
    keyId = `k${created}-${suffix}`;
  }
  const key = options.random.bytes(KEY_LENGTH);
  const recoveryCode = await writeKeyFile(options, keyId, created, key, options.passphrase);
  return { keyring: { current: keyId, keys: { ...options.keyring.keys, [keyId]: key } }, recoveryCode };
}

/** Re-wrap every key in `keyring` under a new passphrase, keeping each recovery code. */
export async function changePassphrase(options: Omit<RotateKeyOptions, "passphrase"> & { readonly newPassphrase: string }): Promise<void> {
  validateKeyring(options.keyring);
  for (const file of await readKeyFiles(options.store, options.dataset)) {
    const key = Object.hasOwn(options.keyring.keys, file.keyId) ? options.keyring.keys[file.keyId] : undefined;
    if (!key) continue;
    if (!equal(file.check, keyCheck(key, options.dataset, file.keyId))) {
      throw new DeaddropError("DEADDROP_KEY_MISMATCH", `Key ${file.keyId} in the keyring does not match storage`);
    }
    const passphraseWrap = await wrapWithPassphrase(options, file.keyId, key, options.newPassphrase);
    const recoveryWraps = file.wraps.filter((wrap) => wrap["kind"] === "recovery");
    await options.store.put(keyFileKey(options.dataset, file.keyId), encodeKeyFile(file.keyId, file.created, file.check, [passphraseWrap, ...recoveryWraps]));
  }
}

/**
 * Compare a keyring with the key checks in storage. Returns the ids of keys
 * that storage knows under a different value. Keys storage has no file for
 * (raw keys the app manages itself) are not checked.
 */
export async function checkKeyring(store: BlobStore, dataset: string, keyring: Keyring, only?: readonly string[]): Promise<string[]> {
  const mismatched: string[] = [];
  for (const keyId of only ?? Object.keys(keyring.keys)) {
    const bytes = await store.get(keyFileKey(dataset, keyId));
    if (!bytes) continue;
    const file = parseKeyFile(bytes, keyId);
    if (!equal(file.check, keyCheck(keyring.keys[keyId]!, dataset, keyId))) mismatched.push(keyId);
  }
  return mismatched;
}

/** A fresh recovery code: 20 random bytes as 32 Crockford base32 characters in groups of four. */
export function formatRecoveryCode(bytes: Uint8Array): string {
  let bits = 0;
  let buffer = 0;
  let out = "";
  for (const byte of bytes) {
    buffer = (buffer << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += CROCKFORD[(buffer >>> (bits - 5)) & 31];
      bits -= 5;
    }
    buffer &= (1 << bits) - 1;
  }
  return out.match(/.{1,4}/g)!.join("-");
}

/** Parse a recovery code typed by a person: case, dashes and spaces do not matter, and I/L read as 1, O as 0. */
export function parseRecoveryCode(code: string): Uint8Array {
  const clean = code.toUpperCase().replace(/[\s-]/g, "").replace(/[IL]/g, "1").replace(/O/g, "0");
  if (clean.length !== 32) throw new DeaddropError("DEADDROP_UNLOCK", "A recovery code has 32 characters");
  const out = new Uint8Array(RECOVERY_BYTES);
  let bits = 0;
  let buffer = 0;
  let index = 0;
  for (const char of clean) {
    const value = CROCKFORD.indexOf(char);
    if (value < 0) throw new DeaddropError("DEADDROP_UNLOCK", "The recovery code has an invalid character");
    buffer = (buffer << 5) | value;
    bits += 5;
    if (bits >= 8) {
      out[index++] = (buffer >>> (bits - 8)) & 0xff;
      bits -= 8;
      buffer &= (1 << bits) - 1;
    }
  }
  return out;
}

// ---------------------------------------------------------------------------

export interface KeyFile {
  readonly keyId: string;
  readonly created: number;
  readonly check: Uint8Array;
  readonly wraps: readonly { readonly [key: string]: CborValue }[];
}

function keyFileKey(dataset: string, keyId: string): string {
  return `${datasetRoot(dataset)}/keys/${keyId}.cbor`;
}

async function listKeyIds(store: BlobStore, dataset: string): Promise<string[]> {
  const prefix = `${datasetRoot(dataset)}/keys/`;
  return (await store.list(prefix))
    .map((key) => /^([A-Za-z0-9_-]{1,32})\.cbor$/.exec(key.slice(prefix.length))?.[1])
    .filter((id): id is string => id !== undefined)
    .sort();
}

async function readKeyFiles(store: BlobStore, dataset: string): Promise<KeyFile[]> {
  const files: KeyFile[] = [];
  for (const keyId of await listKeyIds(store, dataset)) {
    const bytes = await store.get(keyFileKey(dataset, keyId));
    if (!bytes) continue;
    try {
      files.push(parseKeyFile(bytes, keyId));
    } catch (error) {
      if (!(error instanceof DeaddropError)) throw error;
    }
  }
  return files;
}

async function writeKeyFile(options: CreateDatasetOptions | RotateKeyOptions, keyId: string, created: number, key: Uint8Array, passphrase: string): Promise<string> {
  const codeBytes = options.random.bytes(RECOVERY_BYTES);
  const wraps = [
    await wrapWithPassphrase(options, keyId, key, passphrase),
    wrapWithRecovery(options, keyId, key, codeBytes),
  ];
  await options.store.put(keyFileKey(options.dataset, keyId), encodeKeyFile(keyId, created, keyCheck(key, options.dataset, keyId), wraps));
  return formatRecoveryCode(codeBytes);
}

function encodeKeyFile(keyId: string, created: number, check: Uint8Array, wraps: readonly CborValue[]): Uint8Array {
  return encodeCbor({ check, created: BigInt(created), keyId, wraps });
}

export function parseKeyFile(bytes: Uint8Array, keyId: string): KeyFile {
  const value = decodeLimited(bytes, "key file");
  if (!isRecord(value)) throw new DeaddropError("DEADDROP_FORMAT", "Key file is malformed");
  const { check, created, wraps } = value;
  if (value["keyId"] !== keyId || !(check instanceof Uint8Array) || check.length !== CHECK_LENGTH ||
      typeof created !== "bigint" || created < 1n || created > 1_000_000n || !Array.isArray(wraps) ||
      !(wraps as readonly CborValue[]).every(isRecord)) {
    throw new DeaddropError("DEADDROP_FORMAT", "Key file is malformed");
  }
  return { keyId, created: Number(created), check, wraps: wraps as KeyFile["wraps"] };
}

async function wrapWithPassphrase(options: { readonly dataset: string; readonly random: Random; readonly kdf?: KdfParams }, keyId: string, key: Uint8Array, passphrase: string): Promise<CborValue> {
  const kdf = options.kdf ?? DEFAULT_KDF;
  const salt = options.random.bytes(SALT_LENGTH);
  const kek = await passphraseKek(passphrase, salt, kdf);
  const nonce = options.random.bytes(NONCE_LENGTH);
  const ct = xchacha20poly1305(kek, nonce, wrapAad(options.dataset, keyId, "passphrase")).encrypt(key);
  return { ct, kind: "passphrase", m: BigInt(kdf.m), nonce, p: BigInt(kdf.p), salt, t: BigInt(kdf.t) };
}

function wrapWithRecovery(options: { readonly dataset: string; readonly random: Random }, keyId: string, key: Uint8Array, codeBytes: Uint8Array): CborValue {
  const salt = options.random.bytes(SALT_LENGTH);
  const nonce = options.random.bytes(NONCE_LENGTH);
  const ct = xchacha20poly1305(recoveryKek(codeBytes, salt), nonce, wrapAad(options.dataset, keyId, "recovery")).encrypt(key);
  return { ct, kind: "recovery", nonce, salt };
}

async function unlock(store: BlobStore, dataset: string, secret: { readonly kind: "passphrase" | "recovery"; readonly secret: string }): Promise<Keyring> {
  const codeBytes = secret.kind === "recovery" ? parseRecoveryCode(secret.secret) : undefined;
  const keys: Record<string, Uint8Array> = {};
  let newest: KeyFile | undefined;
  for (const file of await readKeyFiles(store, dataset)) {
    for (const wrap of file.wraps) {
      if (wrap["kind"] !== secret.kind) continue;
      const { ct, nonce, salt } = wrap;
      if (!(ct instanceof Uint8Array) || !(nonce instanceof Uint8Array) || nonce.length !== NONCE_LENGTH || !(salt instanceof Uint8Array)) continue;
      let kek: Uint8Array;
      if (codeBytes) {
        kek = recoveryKek(codeBytes, salt);
      } else {
        const kdf = readKdf(wrap);
        if (!kdf) continue;
        kek = await passphraseKek(secret.secret, salt, kdf);
      }
      let key: Uint8Array;
      try {
        key = xchacha20poly1305(kek, nonce, wrapAad(dataset, file.keyId, secret.kind)).decrypt(ct);
      } catch {
        continue;
      }
      if (key.length !== KEY_LENGTH || !equal(file.check, keyCheck(key, dataset, file.keyId))) continue;
      keys[file.keyId] = key;
      if (!newest || file.created > newest.created || (file.created === newest.created && file.keyId > newest.keyId)) newest = file;
      break;
    }
  }
  if (!newest) {
    throw new DeaddropError("DEADDROP_UNLOCK", secret.kind === "passphrase" ? "The passphrase does not unlock any key" : "The recovery code does not unlock any key");
  }
  return { current: newest.keyId, keys };
}

function readKdf(wrap: { readonly [key: string]: CborValue }): KdfParams | undefined {
  const { m, t, p } = wrap;
  if (typeof m !== "bigint" || typeof t !== "bigint" || typeof p !== "bigint") return undefined;
  const kdf = { m: Number(m), t: Number(t), p: Number(p) };
  if (kdf.t < 1 || kdf.p < 1 || kdf.m < 8 * kdf.p || kdf.m > MAX_KDF.m || kdf.t > MAX_KDF.t || kdf.p > MAX_KDF.p) return undefined;
  return kdf;
}

function passphraseKek(passphrase: string, salt: Uint8Array, kdf: KdfParams): Promise<Uint8Array> {
  return argon2idAsync(utf8ToBytes(passphrase.normalize("NFKC")), salt, { ...kdf, dkLen: KEY_LENGTH });
}

function recoveryKek(codeBytes: Uint8Array, salt: Uint8Array): Uint8Array {
  return hkdf(sha256, codeBytes, salt, utf8ToBytes("deaddrop/recovery/v1"), KEY_LENGTH);
}

function wrapAad(dataset: string, keyId: string, kind: string): Uint8Array {
  return encodeCbor({ dataset, keyId, kind, purpose: "deaddrop/key-wrap/v1" });
}

export function keyCheck(key: Uint8Array, dataset: string, keyId: string): Uint8Array {
  const checkKey = hkdf(sha256, key, undefined, utf8ToBytes("deaddrop/key-check/v1"), KEY_LENGTH);
  return hmac(sha256, checkKey, encodeCbor({ dataset, keyId })).subarray(0, CHECK_LENGTH);
}

function decodeLimited(bytes: Uint8Array, what: string): CborValue {
  if (bytes.length > MAX_FILE_BYTES) throw new DeaddropError("DEADDROP_FORMAT", `${what} is too large`);
  return decodeCbor(bytes);
}

function isRecord(value: CborValue | undefined): value is { readonly [key: string]: CborValue } {
  return typeof value === "object" && value !== null && !Array.isArray(value) && !(value instanceof Uint8Array);
}

function equal(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && compareBytes(a, b) === 0;
}
