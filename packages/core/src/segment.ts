/**
 * Segment and checkpoint files: what a site writes to storage.
 *
 * ```text
 * "DDRP" | formatVersion u16 BE | kind u8 | bodyLength u32 BE | body (CBOR) | SHA-256 of everything before
 * ```
 *
 * Kind 1 carries the body in the clear. Kind 2 (end-to-end encrypted)
 * carries `{ct, keyId, nonce}` instead, where `ct` seals the same body (see
 * `crypto.ts`). The outer hash still lets readers tell a partial file from a
 * complete one without any key.
 *
 * Kinds 5 and 6 are snapshots: the same body plus a `frontier` naming every
 * segment and checkpoint (of any site) whose cells it holds.
 *
 * Kinds 3 and 4 are checkpoints, plain and sealed: the same body plus a
 * `covers` list of segment names, holding the fold of those segments, so they
 * can be deleted.
 *
 * The file name is `<seq:012>-<first 16 hex chars of the hash>.seg` under
 * `sites/<siteId>/seg/`, or `.ckpt` under `sites/<siteId>/ckpt/`. Readers check the length, the hash, the name, and that
 * the header's dataset, site and seq match the path, so a truncated, swapped or
 * corrupted file is never applied.
 *
 * Format version 2 is for datasets that forget deletions (see `forget.ts`). Its
 * one new file is a snapshot with a `floor`, a time in ms: it leaves out rows
 * whose deletion was forgotten, all of whose cells were stamped before that.
 * Its name carries the floor, `<seq>-<hash>-<floor:015>.snap`, because a new
 * device must start from the highest. Everything else stays version 1.
 */

import { sha256 } from "@noble/hashes/sha2.js";
import { decodeCbor, encodeCbor, type CborValue } from "./cbor.ts";
import { NONCE_LENGTH, open, seal, type Keyring } from "./crypto.ts";
import { DeaddropError } from "./errors.ts";
import type { Random, SqlValue } from "./ports.ts";

/** The newest format this build reads. */
export const FORMAT_VERSION = 2;
/** What files are written as, unless they need something newer. */
export const BASE_FORMAT_VERSION = 1;
/** A segment whose body is deterministic CBOR in the clear. */
export const SEGMENT_KIND = 1;
/** A segment whose body is a CBOR envelope `{ct, keyId, nonce}` sealing the plaintext body. */
export const SEALED_SEGMENT_KIND = 2;
/** A checkpoint in the clear. */
export const CHECKPOINT_KIND = 3;
/** A sealed checkpoint. */
export const SEALED_CHECKPOINT_KIND = 4;
/** A snapshot in the clear. */
export const SNAPSHOT_KIND = 5;
/** A sealed snapshot. */
export const SEALED_SNAPSHOT_KIND = 6;

/** Which file a name or body is: segment, checkpoint or snapshot. */
export type FileKind = "seg" | "ckpt" | "snap";
const KIND_BYTES: Readonly<Record<FileKind, readonly [plain: number, sealed: number]>> = {
  seg: [SEGMENT_KIND, SEALED_SEGMENT_KIND],
  ckpt: [CHECKPOINT_KIND, SEALED_CHECKPOINT_KIND],
  snap: [SNAPSHOT_KIND, SEALED_SNAPSHOT_KIND],
};
/** `<site>/seg/<name>.seg` or `<site>/ckpt/<name>.ckpt`, relative to `sites/`. */
const FRONTIER_ENTRY = /^[0-9a-f]{32}\/(seg\/\d{12}-[0-9a-f]{16}\.seg|ckpt\/\d{12}-[0-9a-f]{16}\.ckpt)$/;
const MAGIC = [0x44, 0x44, 0x52, 0x50]; // "DDRP"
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
  /**
   * Snapshots only: every file, as `<site>/seg/<name>` or
   * `<site>/ckpt/<name>`, whose cells the snapshot holds.
   */
  readonly frontier?: readonly string[];
  /** Snapshots of a dataset that forgets deletions, in ms: older cells it does not hold were forgotten. */
  readonly floor?: number;
}

export interface EncodedSegment {
  readonly name: string;
  readonly bytes: Uint8Array;
}

export function segmentName(seq: number, hash: Uint8Array, kind: FileKind = "seg", floor?: number): string {
  return `${String(seq).padStart(12, "0")}-${toHex(hash.subarray(0, 8))}${floor === undefined ? "" : `-${String(floor).padStart(15, "0")}`}.${kind}`;
}

const SEGMENT_NAME = /^(\d{12})-([0-9a-f]{16})(?:\.(seg|ckpt|snap)|-(\d{15})\.snap)$/;

/**
 * Parse a segment or checkpoint file name; anything else (temp files,
 * conflicted copies, OS junk) is neither.
 */
export function parseSegmentName(name: string): { readonly seq: number; readonly hashPrefix: string; readonly kind: FileKind; readonly floor?: number } | undefined {
  const match = SEGMENT_NAME.exec(name);
  if (!match) return undefined;
  const named = { seq: Number(match[1]), hashPrefix: match[2]! };
  return match[4] === undefined ? { ...named, kind: match[3] as FileKind } : { ...named, kind: "snap", floor: Number(match[4]) };
}

export interface SegmentEncryption {
  readonly keyring: Keyring;
  readonly random: Random;
}

/**
 * Encode a segment, sealing its body when `encryption` is given. With
 * `checkpoint`, encode a checkpoint covering the site's segments up to `seq`.
 */
export function encodeSegment(segment: Segment, encryption?: SegmentEncryption, fileKind: FileKind = "seg"): EncodedSegment {
  checkExtras(fileKind, segment.covers, segment.frontier, "DEADDROP_INVARIANT");
  if (segment.floor !== undefined && fileKind !== "snap") throw new DeaddropError("DEADDROP_INVARIANT", "Only a snapshot has a floor");
  const version = segment.floor === undefined ? BASE_FORMAT_VERSION : FORMAT_VERSION;
  let body = encodeCbor({
    dataset: segment.dataset,
    site: segment.site,
    seq: BigInt(segment.seq),
    cells: segment.cells.map((cell) => [cell.table, cell.pk, cell.column, cell.hlc, cell.site, cell.value]),
    ...(segment.covers ? { covers: [...segment.covers] } : {}),
    ...(segment.frontier ? { frontier: [...segment.frontier] } : {}),
    ...(segment.floor === undefined ? {} : { floor: BigInt(segment.floor) }),
  });
  let kind = KIND_BYTES[fileKind][0];
  if (encryption) {
    kind = KIND_BYTES[fileKind][1];
    const keyId = encryption.keyring.current;
    const nonce = encryption.random.bytes(NONCE_LENGTH);
    const context = { dataset: segment.dataset, site: segment.site, seq: segment.seq, kind, format: version, keyId };
    const ct = seal(encryption.keyring.keys[keyId]!, nonce, context, body);
    body = encodeCbor({ ct, keyId, nonce });
  }
  const bytes = new Uint8Array(HEADER_LENGTH + body.length + HASH_LENGTH);
  const view = new DataView(bytes.buffer);
  bytes.set(MAGIC, 0);
  view.setUint16(4, version);
  view.setUint8(6, kind);
  view.setUint32(7, body.length);
  bytes.set(body, HEADER_LENGTH);
  const hash = sha256(bytes.subarray(0, HEADER_LENGTH + body.length));
  bytes.set(hash, HEADER_LENGTH + body.length);
  return { name: segmentName(segment.seq, hash, fileKind, segment.floor), bytes };
}

/**
 * Decode and verify a segment read from `sites/<expected.site>/seg/<expected.name>`.
 * Throws `DEADDROP_FORMAT` for anything that is not a complete, intact segment
 * (including a file still being written) and `DEADDROP_FORMAT_TOO_NEW` for a newer
 * format this build must not guess at.
 *
 * With a `keyring`, only sealed segments are accepted: a plaintext one throws
 * `DEADDROP_PLAINTEXT`, so storage cannot inject unauthenticated data. Without
 * one, a sealed segment throws `DEADDROP_KEY_REQUIRED`. A sealed segment under an
 * unknown key id throws `DEADDROP_KEY_UNKNOWN`; one that fails authentication
 * throws `DEADDROP_DECRYPT`.
 */
export function decodeSegment(
  bytes: Uint8Array,
  expected: { readonly dataset: string; readonly site: string; readonly name: string },
  keyring?: Keyring,
): Segment {
  const parsedName = parseSegmentName(expected.name);
  if (!parsedName) throw new DeaddropError("DEADDROP_FORMAT", "Not a segment file name");
  if (bytes.length < HEADER_LENGTH + HASH_LENGTH || bytes.length > MAX_SEGMENT_BYTES) {
    throw new DeaddropError("DEADDROP_FORMAT", "Segment has an impossible length");
  }
  for (let index = 0; index < MAGIC.length; index += 1) {
    if (bytes[index] !== MAGIC[index]) throw new DeaddropError("DEADDROP_FORMAT", "Not a deaddrop segment");
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const version = view.getUint16(4);
  const tooNew = version > FORMAT_VERSION;
  const kind = view.getUint8(6);
  const [plainKind, sealedKind] = KIND_BYTES[parsedName.kind];
  if (!tooNew && version !== (parsedName.floor === undefined ? BASE_FORMAT_VERSION : FORMAT_VERSION) || (!tooNew && kind !== plainKind && kind !== sealedKind)) {
    throw new DeaddropError("DEADDROP_FORMAT", "Unsupported version, or a kind that does not match the file name");
  }
  const bodyLength = view.getUint32(7);
  if (HEADER_LENGTH + bodyLength + HASH_LENGTH !== bytes.length) {
    throw new DeaddropError("DEADDROP_FORMAT", "Segment length does not match its header");
  }
  const hash = sha256(bytes.subarray(0, HEADER_LENGTH + bodyLength));
  if (!equalBytes(hash, bytes.subarray(HEADER_LENGTH + bodyLength))) {
    throw new DeaddropError("DEADDROP_FORMAT", "Segment hash does not match its contents");
  }
  if (toHex(hash.subarray(0, 8)) !== parsedName.hashPrefix) {
    throw new DeaddropError("DEADDROP_FORMAT", "Segment hash does not match its name");
  }
  // Only now: a damaged file must not pass for a newer one, which is waited for.
  if (tooNew) throw new DeaddropError("DEADDROP_FORMAT_TOO_NEW", `Segment format ${version} is newer than this build`);
  let body = bytes.subarray(HEADER_LENGTH, HEADER_LENGTH + bodyLength);
  if (kind === plainKind && keyring) {
    throw new DeaddropError("DEADDROP_PLAINTEXT", "Plaintext segment in a dataset read with a key");
  }
  if (kind === sealedKind) {
    if (!keyring) throw new DeaddropError("DEADDROP_KEY_REQUIRED", "Segment is encrypted and no key was given");
    const envelope = decodeCbor(body);
    if (!isRecord(envelope)) throw new DeaddropError("DEADDROP_FORMAT", "Sealed segment envelope is not a map");
    const { ct, keyId, nonce } = envelope;
    if (!(ct instanceof Uint8Array) || typeof keyId !== "string" || !(nonce instanceof Uint8Array) ||
        nonce.length !== NONCE_LENGTH || Object.keys(envelope).length !== 3) {
      throw new DeaddropError("DEADDROP_FORMAT", "Sealed segment envelope is malformed");
    }
    const key = Object.hasOwn(keyring.keys, keyId) ? keyring.keys[keyId] : undefined;
    if (!key) throw new DeaddropError("DEADDROP_KEY_UNKNOWN", `Segment is sealed with key ${keyId}, which this device does not hold`);
    const context = { dataset: expected.dataset, site: expected.site, seq: parsedName.seq, kind, format: version, keyId };
    body = open(key, nonce, context, ct);
  }
  const segment = readBody(decodeCbor(body), parsedName.kind);
  if (segment.dataset !== expected.dataset || segment.site !== expected.site || segment.seq !== parsedName.seq || segment.floor !== parsedName.floor) {
    throw new DeaddropError("DEADDROP_FORMAT", "Segment header does not match its location");
  }
  return segment;
}

/** The id of the key a segment is sealed with, or `undefined` for plaintext. Verify the bytes first. */
export function sealingKeyId(bytes: Uint8Array): string | undefined {
  const body = decodeCbor(bytes.subarray(HEADER_LENGTH, bytes.length - HASH_LENGTH));
  const keyId = isRecord(body) ? body["keyId"] : undefined;
  return typeof keyId === "string" ? keyId : undefined;
}

/** Checkpoints, and only checkpoints, carry `covers`; snapshots, and only snapshots, carry `frontier`. */
function checkExtras(kind: FileKind, covers: unknown, frontier: unknown, code: "DEADDROP_FORMAT" | "DEADDROP_INVARIANT"): void {
  if ((kind === "ckpt") !== (covers !== undefined) || (kind === "snap") !== (frontier !== undefined)) {
    throw new DeaddropError(code, "Only a checkpoint lists covered segments, and only a snapshot has a frontier");
  }
  if (covers !== undefined && (!Array.isArray(covers) ||
      !covers.every((name) => typeof name === "string" && parseSegmentName(name)?.kind === "seg"))) {
    throw new DeaddropError(code, "Checkpoint covers list is malformed");
  }
  if (frontier !== undefined && (!Array.isArray(frontier) ||
      !frontier.every((entry) => typeof entry === "string" && FRONTIER_ENTRY.test(entry)))) {
    throw new DeaddropError(code, "Snapshot frontier is malformed");
  }
}

function readBody(body: CborValue, kind: FileKind): Segment {
  if (!isRecord(body)) throw new DeaddropError("DEADDROP_FORMAT", "Segment body is not a map");
  const { dataset, site, seq, cells, covers, frontier, floor } = body;
  checkExtras(kind, covers, frontier, "DEADDROP_FORMAT");
  // Exactly the known keys: anything new needs a new format version. That a
  // floor belongs there is checked against the file name.
  if (Object.keys(body).length !== 4 + (covers !== undefined ? 1 : 0) + (frontier !== undefined ? 1 : 0) + (floor !== undefined ? 1 : 0)) {
    throw new DeaddropError("DEADDROP_FORMAT", "Segment body has a key its format does not define");
  }
  if (typeof dataset !== "string" || typeof site !== "string" || typeof seq !== "bigint" || !Array.isArray(cells)) {
    throw new DeaddropError("DEADDROP_FORMAT", "Segment body is missing fields");
  }
  if (seq < 1n || seq > BigInt(Number.MAX_SAFE_INTEGER)) throw new DeaddropError("DEADDROP_FORMAT", "Segment seq is out of range");
  return {
    dataset,
    site,
    seq: Number(seq),
    cells: (cells as readonly CborValue[]).map(readCell),
    ...(covers !== undefined ? { covers: covers as readonly string[] } : {}),
    ...(frontier !== undefined ? { frontier: frontier as readonly string[] } : {}),
    ...(floor !== undefined ? { floor: readTime(floor) } : {}),
  };
}

function readTime(value: CborValue): number {
  if (typeof value !== "bigint" || value < 0n || value > MAX_TIME) throw new DeaddropError("DEADDROP_FORMAT", "Snapshot floor is out of range");
  return Number(value);
}

/** The latest time, in ms, a stamp can hold. */
const MAX_TIME = (1n << 47n) - 1n;
/** The largest integer SQLite holds. */
const MAX_INTEGER = (1n << 63n) - 1n;

function readCell(raw: CborValue): Cell {
  if (!Array.isArray(raw) || raw.length !== 6) throw new DeaddropError("DEADDROP_FORMAT", "Segment cell is malformed");
  const [table, pk, column, hlc, site, value] = raw as readonly CborValue[];
  if (typeof table !== "string" || typeof column !== "string" || typeof hlc !== "bigint" || typeof site !== "string" ||
      hlc < 0n || hlc > MAX_INTEGER || !isSqlValue(pk) || !isSqlValue(value)) {
    throw new DeaddropError("DEADDROP_FORMAT", "Segment cell is malformed");
  }
  return { table, pk: pk as SqlValue, column, hlc, site, value: value as SqlValue };
}

function isSqlValue(value: CborValue | undefined): boolean {
  if (typeof value === "bigint") return value >= -MAX_INTEGER - 1n && value <= MAX_INTEGER;
  return value === null || typeof value === "number" || typeof value === "string" ||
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
