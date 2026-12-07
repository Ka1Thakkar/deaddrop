/**
 * Segment files: the only thing a site ever writes to storage in milestone 1.
 *
 * ```text
 * "BYOB" | formatVersion u16 BE | kind u8 | bodyLength u32 BE | body (CBOR) | SHA-256 of everything before
 * ```
 *
 * The file name is `<seq:012>-<first 16 hex chars of the hash>.seg` under
 * `sites/<siteId>/seg/`. Readers check the length, the hash, the name, and that
 * the header's dataset, site and seq match the path, so a truncated, swapped or
 * corrupted file is never applied.
 */

import { sha256 } from "@noble/hashes/sha2";
import { decodeCbor, encodeCbor, type CborValue } from "./cbor.ts";
import { ByobError } from "./errors.ts";
import type { SqlValue } from "./ports.ts";

export const FORMAT_VERSION = 1;
export const SEGMENT_KIND = 1;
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
}

export interface EncodedSegment {
  readonly name: string;
  readonly bytes: Uint8Array;
}

export function segmentName(seq: number, hash: Uint8Array): string {
  return `${String(seq).padStart(12, "0")}-${toHex(hash.subarray(0, 8))}.seg`;
}

const SEGMENT_NAME = /^(\d{12})-([0-9a-f]{16})\.seg$/;

/** Parse a segment file name; anything else (temp files, conflicted copies, OS junk) is not a segment. */
export function parseSegmentName(name: string): { readonly seq: number; readonly hashPrefix: string } | undefined {
  const match = SEGMENT_NAME.exec(name);
  if (!match) return undefined;
  return { seq: Number(match[1]), hashPrefix: match[2]! };
}

export function encodeSegment(segment: Segment): EncodedSegment {
  const body = encodeCbor({
    dataset: segment.dataset,
    site: segment.site,
    seq: BigInt(segment.seq),
    cells: segment.cells.map((cell) => [cell.table, cell.pk, cell.column, cell.hlc, cell.site, cell.value]),
  });
  const bytes = new Uint8Array(HEADER_LENGTH + body.length + HASH_LENGTH);
  const view = new DataView(bytes.buffer);
  bytes.set(MAGIC, 0);
  view.setUint16(4, FORMAT_VERSION);
  view.setUint8(6, SEGMENT_KIND);
  view.setUint32(7, body.length);
  bytes.set(body, HEADER_LENGTH);
  const hash = sha256(bytes.subarray(0, HEADER_LENGTH + body.length));
  bytes.set(hash, HEADER_LENGTH + body.length);
  return { name: segmentName(segment.seq, hash), bytes };
}

/**
 * Decode and verify a segment read from `sites/<expected.site>/seg/<expected.name>`.
 * Throws `BYOB_FORMAT` for anything that is not a complete, intact segment
 * (including a file still being written) and `BYOB_FORMAT_TOO_NEW` for a newer
 * format this build must not guess at.
 */
export function decodeSegment(
  bytes: Uint8Array,
  expected: { readonly dataset: string; readonly site: string; readonly name: string },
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
  if (version !== FORMAT_VERSION || view.getUint8(6) !== SEGMENT_KIND) {
    throw new ByobError("BYOB_FORMAT", "Unsupported segment version or kind");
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
  const body = decodeCbor(bytes.subarray(HEADER_LENGTH, HEADER_LENGTH + bodyLength));
  const segment = readBody(body);
  if (segment.dataset !== expected.dataset || segment.site !== expected.site || segment.seq !== parsedName.seq) {
    throw new ByobError("BYOB_FORMAT", "Segment header does not match its location");
  }
  return segment;
}

function readBody(body: CborValue): Segment {
  if (!isRecord(body)) throw new ByobError("BYOB_FORMAT", "Segment body is not a map");
  const { dataset, site, seq, cells } = body;
  if (typeof dataset !== "string" || typeof site !== "string" || typeof seq !== "bigint" || !Array.isArray(cells)) {
    throw new ByobError("BYOB_FORMAT", "Segment body is missing fields");
  }
  if (seq < 1n || seq > BigInt(Number.MAX_SAFE_INTEGER)) throw new ByobError("BYOB_FORMAT", "Segment seq is out of range");
  return {
    dataset,
    site,
    seq: Number(seq),
    cells: (cells as readonly CborValue[]).map(readCell),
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
