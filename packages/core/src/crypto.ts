/**
 * End-to-end encryption of segment bodies.
 *
 * Each dataset key is 32 random bytes that only devices hold. A segment body
 * is sealed with XChaCha20-Poly1305 under `HKDF-SHA256(key, info "deaddrop/seg/v1")`
 * with a random 24-byte nonce. The associated data binds the ciphertext to
 * its dataset, site, seq, kind, format and key id, so storage cannot move,
 * rename or replay it. Plaintext is padded with PADMÉ so sizes leak less.
 */

import { xchacha20poly1305 } from "@noble/ciphers/chacha.js";
import { hkdf } from "@noble/hashes/hkdf.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { encodeCbor } from "./cbor.ts";
import { DeaddropError } from "./errors.ts";

export const KEY_LENGTH = 32;
export const NONCE_LENGTH = 24;
const SEGMENT_INFO = Uint8Array.from("deaddrop/seg/v1", (char) => char.charCodeAt(0));
const KEY_ID = /^[A-Za-z0-9_-]{1,32}$/;

/**
 * The keys a device holds. `current` names the key new segments are sealed
 * with; the others stay readable after a rotation.
 */
export interface Keyring {
  readonly current: string;
  readonly keys: Readonly<Record<string, Uint8Array>>;
}

export function validateKeyring(keyring: Keyring): void {
  for (const [id, key] of Object.entries(keyring.keys)) {
    if (!KEY_ID.test(id)) throw new DeaddropError("DEADDROP_KEY", `Key id ${JSON.stringify(id)} is invalid`);
    if (!(key instanceof Uint8Array) || key.length !== KEY_LENGTH) {
      throw new DeaddropError("DEADDROP_KEY", `Key ${id} must be ${KEY_LENGTH} bytes`);
    }
  }
  if (!Object.hasOwn(keyring.keys, keyring.current)) {
    throw new DeaddropError("DEADDROP_KEY", `The current key ${keyring.current} is not in the keyring`);
  }
}

const subkeys = new WeakMap<Uint8Array, Uint8Array>();

function segmentSubkey(key: Uint8Array): Uint8Array {
  let subkey = subkeys.get(key);
  if (!subkey) {
    subkey = hkdf(sha256, key, undefined, SEGMENT_INFO, KEY_LENGTH);
    subkeys.set(key, subkey);
  }
  return subkey;
}

export interface SealContext {
  readonly dataset: string;
  readonly site: string;
  readonly seq: number;
  readonly kind: number;
  readonly format: number;
  readonly keyId: string;
}

function associatedData(context: SealContext): Uint8Array {
  return encodeCbor({
    dataset: context.dataset,
    format: BigInt(context.format),
    keyId: context.keyId,
    kind: BigInt(context.kind),
    seq: BigInt(context.seq),
    site: context.site,
  });
}

/** PADMÉ: pad to a length whose low bits are zero, leaking O(log log L) bits of L. */
export function padmeLength(length: number): number {
  if (length < 2) return length;
  const exponent = 31 - Math.clz32(length);
  const bits = 31 - Math.clz32(exponent) + 1;
  const mask = (1 << (exponent - bits)) - 1;
  return (length + mask) & ~mask;
}

export function seal(key: Uint8Array, nonce: Uint8Array, context: SealContext, body: Uint8Array): Uint8Array {
  const padded = new Uint8Array(padmeLength(4 + body.length));
  new DataView(padded.buffer).setUint32(0, body.length);
  padded.set(body, 4);
  return xchacha20poly1305(segmentSubkey(key), nonce, associatedData(context)).encrypt(padded);
}

/** Open a sealed body. Throws `DEADDROP_DECRYPT` for a wrong key, tampering, or bad padding. */
export function open(key: Uint8Array, nonce: Uint8Array, context: SealContext, sealed: Uint8Array): Uint8Array {
  let padded: Uint8Array;
  try {
    padded = xchacha20poly1305(segmentSubkey(key), nonce, associatedData(context)).decrypt(sealed);
  } catch {
    throw new DeaddropError("DEADDROP_DECRYPT", `Segment does not decrypt under key ${context.keyId}`);
  }
  if (padded.length < 4) throw new DeaddropError("DEADDROP_DECRYPT", "Sealed body is too short");
  const length = new DataView(padded.buffer, padded.byteOffset, padded.byteLength).getUint32(0);
  if (4 + length > padded.length || padded.length !== padmeLength(4 + length)) {
    throw new DeaddropError("DEADDROP_DECRYPT", "Sealed body has invalid padding");
  }
  for (let index = 4 + length; index < padded.length; index += 1) {
    if (padded[index] !== 0) throw new DeaddropError("DEADDROP_DECRYPT", "Sealed body has invalid padding");
  }
  return padded.subarray(4, 4 + length);
}
