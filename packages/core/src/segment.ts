/**
 * Segment and checkpoint files: what a site writes to storage.
 *
 * ```text
 * "BYOB" | formatVersion u16 BE | kind u8 | bodyLength u32 BE | body (CBOR) | SHA-256 of everything before
 * ```
 *
 * Kind 1 carries the body in the clear. Kind 2 (end-to-end encrypted)
 * carries `{ct, keyId, nonce}` instead, where `ct` seals the same body (see
 * `crypto.ts`). The outer hash still lets readers tell a partial file from a
 * complete one without any key.
 *
 * Kinds 3 and 4 are checkpoints, plain and sealed: the same body plus a
 * `covers` list of segment names, holding the fold of those segments, so they
 * can be deleted.
 *
 * The file name is `<seq:012>-<first 16 hex chars of the hash>.seg` under
 * `sites/<siteId>/seg/`, or `.ckpt` under `sites/<siteId>/ckpt/`. Readers check the length, the hash, the name, and that
 * the header's dataset, site and seq match the path, so a truncated, swapped or
 * corrupted file is never applied.
 */

import { sha256 } from "@noble/hashes/sha2.js";
import { decodeCbor, encodeCbor, type CborValue } from "./cbor.ts";
import { NONCE_LENGTH, open, seal, type Keyring } from "./crypto.ts";
import { ByobError } from "./errors.ts";
import type { Random, SqlValue } from "./ports.ts";

export const FORMAT_VERSION = 1;
/** A segment whose body is deterministic CBOR in the clear. */
export const SEGMENT_KIND = 1;
/** A segment whose body is a CBOR envelope `{ct, keyId, nonce}` sealing the plaintext body. */
export const SEALED_SEGMENT_KIND = 2;
/** A checkpoint in the clear. */
export const CHECKPOINT_KIND = 3;
/** A sealed checkpoint. */
export const SEALED_CHECKPOINT_KIND = 4;
const MAGIC = [0x42, 0x59, 0x4f, 0x42]; // "BYOB"
const HEADER_LENGTH = 4 + 2 + 1 + 4;
const HASH_LENGTH = 32;
/** A single segment may not exceed this, so a hostile file cannot exhaust memory. */
export const MAX_SEGMENT_BYTES = 64 * 1024 * 1024;

/** One cell's state: the value a column (or `-`, the row-existence register) holds and who stamped it. */
export interface Cell {
  readonly table: string;
  readonly pk: SqlValue;
  readonly column: string;
  readonly hlc: bigint;
  readonly site: string;
  readonly value: SqlValue;
}

export interface Segment {
  readonly dataset: string;
  readonly site: string;
  readonly seq: number;
  readonly cells: readonly Cell[];
  /**
   * Checkpoints only: the names of this site's segments whose cells the
   * checkpoint holds. Readers skip exactly these, never "everything up to
   * seq", so a restored device that reuses a seq cannot hide its new segment.
   */
  readonly covers?: readonly string[];
}

export interface EncodedSegment {
  readonly name: string;
  readonly bytes: Uint8Array;
}

export function segmentName(seq: number, hash: Uint8Array, checkpoint = false): string {
  return `${String(seq).padStart(12, "0")}-${toHex(hash.subarray(0, 8))}.${checkpoint ? "ckpt" : "seg"}`;
}

const SEGMENT_NAME = /^(\d{12})-([0-9a-f]{16})\.(seg|ckpt)$/;

/**
 * Parse a segment or checkpoint file name; anything else (temp files,
 * conflicted copies, OS junk) is neither.
 */
export function parseSegmentName(name: string): { readonly seq: number; readonly hashPrefix: string; readonly checkpoint: boolean } | undefined {
  const match = SEGMENT_NAME.exec(name);
  if (!match) return undefined;
  return { seq: Number(match[1]), hashPrefix: match[2]!, checkpoint: match[3] === "ckpt" };
}

export interface SegmentEncryption {
  readonly keyring: Keyring;
  readonly random: Random;
}

/**
 * Encode a segment, sealing its body when `encryption` is given. With
 * `checkpoint`, encode a checkpoint covering the site's segments up to `seq`.
 */
export function encodeSegment(segment: Segment, encryption?: SegmentEncryption, checkpoint = false): EncodedSegment {
  if (checkpoint !== (segment.covers !== undefined)) {
    throw new ByobError("BYOB_INVARIANT", "A checkpoint, and only a checkpoint, lists the segments it covers");
  }
  let body = encodeCbor({
    dataset: segment.dataset,
    site: segment.site,
    seq: BigInt(segment.seq),
    cells: segment.cells.map((cell) => [cell.table, cell.pk, cell.column, cell.hlc, cell.site, cell.value]),
    ...(segment.covers ? { covers: [...segment.covers] } : {}),
  });
  let kind = checkpoint ? CHECKPOINT_KIND : SEGMENT_KIND;
  if (encryption) {
    kind = checkpoint ? SEALED_CHECKPOINT_KIND : SEALED_SEGMENT_KIND;
    const keyId = encryption.keyring.current;
    const nonce = encryption.random.bytes(NONCE_LENGTH);
    const context = { dataset: segment.dataset, site: segment.site, seq: segment.seq, kind, format: FORMAT_VERSION, keyId };
    const ct = seal(encryption.keyring.keys[keyId]!, nonce, context, body);
    body = encodeCbor({ ct, keyId, nonce });
  }
  const bytes = new Uint8Array(HEADER_LENGTH + body.length + HASH_LENGTH);
  const view = new DataView(bytes.buffer);
  bytes.set(MAGIC, 0);
  view.setUint16(4, FORMAT_VERSION);
  view.setUint8(6, kind);
  view.setUint32(7, body.length);
  bytes.set(body, HEADER_LENGTH);
  const hash = sha256(bytes.subarray(0, HEADER_LENGTH + body.length));
  bytes.set(hash, HEADER_LENGTH + body.length);
  return { name: segmentName(segment.seq, hash, checkpoint), bytes };
}

/**
 * Decode and verify a segment read from `sites/<expected.site>/seg/<expected.name>`.
 * Throws `BYOB_FORMAT` for anything that is not a complete, intact segment
 * (including a file still being written) and `BYOB_FORMAT_TOO_NEW` for a newer
 * format this build must not guess at.
 *
 * With a `keyring`, only sealed segments are accepted: a plaintext one throws
 * `BYOB_PLAINTEXT`, so storage cannot inject unauthenticated data. Without
 * one, a sealed segment throws `BYOB_KEY_REQUIRED`. A sealed segment under an
 * unknown key id throws `BYOB_KEY_UNKNOWN`; one that fails authentication
 * throws `BYOB_DECRYPT`.
 */
export function decodeSegment(
  bytes: Uint8Array,
  expected: { readonly dataset: string; readonly site: string; readonly name: string },
  keyring?: Keyring,
): Segment {
  const parsedName = parseSegmentName(expected.name);
  if (!parsedName) throw new ByobError("BYOB_FORMAT", "Not a segment file name");
  if (bytes.length < HEADER_LENGTH + HASH_LENGTH || bytes.length > MAX_SEGMENT_BYTES) {
    throw new ByobError("BYOB_FORMAT", "Segment has an impossible length");
  }
  for (let index = 0; index < MAGIC.length; index += 1) {
    if (bytes[index] !== MAGIC[index]) throw new ByobError("BYOB_FORMAT", "Not a byob-sync segment");
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const version = view.getUint16(4);
  if (version > FORMAT_VERSION) throw new ByobError("BYOB_FORMAT_TOO_NEW", `Segment format ${version} is newer than this build`);
  const kind = view.getUint8(6);
  const plainKind = parsedName.checkpoint ? CHECKPOINT_KIND : SEGMENT_KIND;
  const sealedKind = parsedName.checkpoint ? SEALED_CHECKPOINT_KIND : SEALED_SEGMENT_KIND;
  if (version !== FORMAT_VERSION || (kind !== plainKind && kind !== sealedKind)) {
    throw new ByobError("BYOB_FORMAT", "Unsupported version, or a kind that does not match the file name");
  }
  const bodyLength = view.getUint32(7);
  if (HEADER_LENGTH + bodyLength + HASH_LENGTH !== bytes.length) {
    throw new ByobError("BYOB_FORMAT", "Segment length does not match its header");
  }
  const hash = sha256(bytes.subarray(0, HEADER_LENGTH + bodyLength));
  if (!equalBytes(hash, bytes.subarray(HEADER_LENGTH + bodyLength))) {
    throw new ByobError("BYOB_FORMAT", "Segment hash does not match its contents");
  }
  if (toHex(hash.subarray(0, 8)) !== parsedName.hashPrefix) {
    throw new ByobError("BYOB_FORMAT", "Segment hash does not match its name");
  }
  let body = bytes.subarray(HEADER_LENGTH, HEADER_LENGTH + bodyLength);
  if (kind === plainKind && keyring) {
    throw new ByobError("BYOB_PLAINTEXT", "Plaintext segment in a dataset read with a key");
  }
  if (kind === sealedKind) {
    if (!keyring) throw new ByobError("BYOB_KEY_REQUIRED", "Segment is encrypted and no key was given");
    const envelope = decodeCbor(body);
    if (!isRecord(envelope)) throw new ByobError("BYOB_FORMAT", "Sealed segment envelope is not a map");
    const { ct, keyId, nonce } = envelope;
    if (!(ct instanceof Uint8Array) || typeof keyId !== "string" || !(nonce instanceof Uint8Array) ||
        nonce.length !== NONCE_LENGTH || Object.keys(envelope).length !== 3) {
      throw new ByobError("BYOB_FORMAT", "Sealed segment envelope is malformed");
    }
    const key = Object.hasOwn(keyring.keys, keyId) ? keyring.keys[keyId] : undefined;
    if (!key) throw new ByobError("BYOB_KEY_UNKNOWN", `Segment is sealed with key ${keyId}, which this device does not hold`);
    const context = { dataset: expected.dataset, site: expected.site, seq: parsedName.seq, kind, format: version, keyId };
    body = open(key, nonce, context, ct);
  }
  const segment = readBody(decodeCbor(body), parsedName.checkpoint);
  if (segment.dataset !== expected.dataset || segment.site !== expected.site || segment.seq !== parsedName.seq) {
    throw new ByobError("BYOB_FORMAT", "Segment header does not match its location");
  }
  return segment;
}

function readBody(body: CborValue, checkpoint: boolean): Segment {
  if (!isRecord(body)) throw new ByobError("BYOB_FORMAT", "Segment body is not a map");
  const { dataset, site, seq, cells, covers } = body;
  if (checkpoint !== (covers !== undefined)) throw new ByobError("BYOB_FORMAT", "Only a checkpoint has a covers list");
  if (covers !== undefined && (!Array.isArray(covers) ||
      !(covers as readonly CborValue[]).every((name) => typeof name === "string" && parseSegmentName(name)?.checkpoint === false))) {
    throw new ByobError("BYOB_FORMAT", "Checkpoint covers list is malformed");
  }
  if (typeof dataset !== "string" || typeof site !== "string" || typeof seq !== "bigint" || !Array.isArray(cells)) {
    throw new ByobError("BYOB_FORMAT", "Segment body is missing fields");
  }
  if (seq < 1n || seq > BigInt(Number.MAX_SAFE_INTEGER)) throw new ByobError("BYOB_FORMAT", "Segment seq is out of range");
  return {
    dataset,
    site,
    seq: Number(seq),
    cells: (cells as readonly CborValue[]).map(readCell),
    ...(covers !== undefined ? { covers: covers as readonly string[] } : {}),
  };
}

function readCell(raw: CborValue): Cell {
  if (!Array.isArray(raw) || raw.length !== 6) throw new ByobError("BYOB_FORMAT", "Segment cell is malformed");
  const [table, pk, column, hlc, site, value] = raw as readonly CborValue[];
  if (typeof table !== "string" || typeof column !== "string" || typeof hlc !== "bigint" || typeof site !== "string" ||
      hlc < 0n || !isSqlValue(pk) || !isSqlValue(value)) {
    throw new ByobError("BYOB_FORMAT", "Segment cell is malformed");
  }
  return { table, pk: pk as SqlValue, column, hlc, site, value: value as SqlValue };
}

function isSqlValue(value: CborValue | undefined): boolean {
  return value === null || typeof value === "bigint" || typeof value === "number" || typeof value === "string" ||
    value instanceof Uint8Array;
}

function isRecord(value: CborValue): value is { readonly [key: string]: CborValue } {
  return typeof value === "object" && value !== null && !Array.isArray(value) && !(value instanceof Uint8Array);
}

export function toHex(bytes: Uint8Array): string {
  let result = "";
  for (const byte of bytes) result += byte.toString(16).padStart(2, "0");
  return result;
}

function equalBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let index = 0; index < a.length; index += 1) if (a[index] !== b[index]) return false;
  return true;
}
