/**
 * A small deterministic CBOR codec (RFC 8949 §4.2.1 core deterministic
 * encoding) covering exactly what segments need:
 *
 * - integers: always `bigint`, any 64-bit signed value;
 * - floats: always `number`, always encoded as float64 so a REAL value never
 *   turns into an INTEGER on the other side;
 * - text, byte strings, arrays, `null`, booleans;
 * - maps with text keys, sorted by their encoded bytes.
 *
 * Decoding is strict: it rejects non-shortest encodings, indefinite lengths,
 * duplicate or unsorted map keys, unsupported types, and trailing bytes. Every
 * byte comes from untrusted storage.
 */

import { DeaddropError } from "./errors.ts";

export type CborValue =
  | null
  | boolean
  | bigint
  | number
  | string
  | Uint8Array
  | readonly CborValue[]
  | { readonly [key: string]: CborValue };

const MAX_DEPTH = 16;
const MAX_U64 = (1n << 64n) - 1n;
// The core compiles without DOM or Node types, so ambient I/O is unavailable by
// construction. These two pure encoding APIs exist on every target runtime.
const encoding = globalThis as unknown as {
  TextEncoder: new () => { encode(input: string): Uint8Array };
  TextDecoder: new (label: string, options: { fatal: boolean; ignoreBOM: boolean }) => { decode(input: Uint8Array): string };
};
const textEncoder = new encoding.TextEncoder();
// "Ignore" means keep: by default a leading U+FEFF is dropped, which would change the text.
const textDecoder = new encoding.TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

class Writer {
  #buffer = new Uint8Array(256);
  #length = 0;

  #reserve(extra: number): void {
    if (this.#length + extra <= this.#buffer.length) return;
    let size = this.#buffer.length * 2;
    while (size < this.#length + extra) size *= 2;
    const next = new Uint8Array(size);
    next.set(this.#buffer.subarray(0, this.#length));
    this.#buffer = next;
  }

  byte(value: number): void {
    this.#reserve(1);
    this.#buffer[this.#length++] = value;
  }

  bytes(value: Uint8Array): void {
    this.#reserve(value.length);
    this.#buffer.set(value, this.#length);
    this.#length += value.length;
  }

  head(major: number, argument: bigint): void {
    const m = major << 5;
    if (argument < 24n) {
      this.byte(m | Number(argument));
    } else if (argument <= 0xffn) {
      this.byte(m | 24);
      this.byte(Number(argument));
    } else if (argument <= 0xffffn) {
      this.byte(m | 25);
      this.#bigEndian(argument, 2);
    } else if (argument <= 0xffffffffn) {
      this.byte(m | 26);
      this.#bigEndian(argument, 4);
    } else {
      this.byte(m | 27);
      this.#bigEndian(argument, 8);
    }
  }

  #bigEndian(value: bigint, width: number): void {
    for (let shift = (width - 1) * 8; shift >= 0; shift -= 8) {
      this.byte(Number((value >> BigInt(shift)) & 0xffn));
    }
  }

  finish(): Uint8Array {
    return this.#buffer.slice(0, this.#length);
  }
}

export function encodeCbor(value: CborValue): Uint8Array {
  const writer = new Writer();
  write(writer, value, 0);
  return writer.finish();
}

function write(writer: Writer, value: CborValue, depth: number): void {
  if (depth > MAX_DEPTH) throw new DeaddropError("DEADDROP_FORMAT", "CBOR value is nested too deeply");
  if (value === null) return writer.byte(0xf6);
  if (value === false) return writer.byte(0xf4);
  if (value === true) return writer.byte(0xf5);
  if (typeof value === "bigint") {
    if (value >= 0n) {
      if (value > MAX_U64) throw new DeaddropError("DEADDROP_FORMAT", "Integer exceeds 64 bits");
      return writer.head(0, value);
    }
    const argument = -1n - value;
    if (argument > MAX_U64) throw new DeaddropError("DEADDROP_FORMAT", "Integer exceeds 64 bits");
    return writer.head(1, argument);
  }
  if (typeof value === "number") {
    writer.byte(0xfb);
    const bytes = new Uint8Array(8);
    new DataView(bytes.buffer).setFloat64(0, value);
    return writer.bytes(bytes);
  }
  if (typeof value === "string") {
    const bytes = textEncoder.encode(value);
    writer.head(3, BigInt(bytes.length));
    return writer.bytes(bytes);
  }
  if (value instanceof Uint8Array) {
    writer.head(2, BigInt(value.length));
    return writer.bytes(value);
  }
  if (Array.isArray(value)) {
    writer.head(4, BigInt(value.length));
    for (const item of value) write(writer, item, depth + 1);
    return;
  }
  const entries = Object.entries(value as { readonly [key: string]: CborValue })
    .map(([key, item]) => [encodeCbor(key), item] as const)
    .sort(([a], [b]) => compareBytes(a, b));
  writer.head(5, BigInt(entries.length));
  for (const [key, item] of entries) {
    writer.bytes(key);
    write(writer, item, depth + 1);
  }
}

export function compareBytes(a: Uint8Array, b: Uint8Array): number {
  const length = Math.min(a.length, b.length);
  for (let index = 0; index < length; index += 1) {
    const difference = a[index]! - b[index]!;
    if (difference !== 0) return difference;
  }
  return a.length - b.length;
}

export function decodeCbor(bytes: Uint8Array): CborValue {
  const reader = new Reader(bytes);
  const value = reader.value(0);
  if (reader.offset !== bytes.length) throw malformed("trailing bytes");
  return value;
}

function malformed(reason: string): DeaddropError {
  return new DeaddropError("DEADDROP_FORMAT", `Malformed CBOR: ${reason}`);
}

class Reader {
  offset = 0;
  readonly #bytes: Uint8Array;
  readonly #view: DataView;

  constructor(bytes: Uint8Array) {
    this.#bytes = bytes;
    this.#view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }

  #need(count: number): void {
    if (this.offset + count > this.#bytes.length) throw malformed("unexpected end");
  }

  #byte(): number {
    this.#need(1);
    return this.#bytes[this.offset++]!;
  }

  #argument(info: number): bigint {
    if (info < 24) return BigInt(info);
    const width = info === 24 ? 1 : info === 25 ? 2 : info === 26 ? 4 : info === 27 ? 8 : 0;
    if (width === 0) throw malformed("unsupported or indefinite length");
    this.#need(width);
    let value = 0n;
    for (let index = 0; index < width; index += 1) value = (value << 8n) | BigInt(this.#bytes[this.offset++]!);
    const minimum = width === 1 ? 24n : width === 2 ? 0x100n : width === 4 ? 0x10000n : 0x100000000n;
    if (value < minimum) throw malformed("non-shortest integer or length");
    return value;
  }

  #length(info: number): number {
    const length = this.#argument(info);
    if (length > BigInt(this.#bytes.length - this.offset)) throw malformed("length exceeds input");
    return Number(length);
  }

  value(depth: number): CborValue {
    if (depth > MAX_DEPTH) throw malformed("nested too deeply");
    const initial = this.#byte();
    const major = initial >> 5;
    const info = initial & 0x1f;
    switch (major) {
      case 0:
        return this.#argument(info);
      case 1:
        return -1n - this.#argument(info);
      case 2: {
        const length = this.#length(info);
        const value = this.#bytes.slice(this.offset, this.offset + length);
        this.offset += length;
        return value;
      }
      case 3: {
        const length = this.#length(info);
        let value: string;
        try {
          value = textDecoder.decode(this.#bytes.subarray(this.offset, this.offset + length));
        } catch {
          throw malformed("invalid UTF-8");
        }
        this.offset += length;
        return value;
      }
      case 4: {
        const length = this.#length(info);
        const items: CborValue[] = [];
        for (let index = 0; index < length; index += 1) items.push(this.value(depth + 1));
        return items;
      }
      case 5: {
        const length = this.#length(info);
        const result: Record<string, CborValue> = Object.create(null) as Record<string, CborValue>;
        let previousKey: Uint8Array | undefined;
        for (let index = 0; index < length; index += 1) {
          const keyStart = this.offset;
          const key = this.value(depth + 1);
          if (typeof key !== "string") throw malformed("map key is not text");
          const keyBytes = this.#bytes.subarray(keyStart, this.offset);
          if (previousKey && compareBytes(previousKey, keyBytes) >= 0) throw malformed("map keys unsorted or duplicated");
          previousKey = keyBytes;
          result[key] = this.value(depth + 1);
        }
        return result;
      }
      case 7: {
        if (info === 20) return false;
        if (info === 21) return true;
        if (info === 22) return null;
        if (info === 27) {
          this.#need(8);
          const value = this.#view.getFloat64(this.offset);
          this.offset += 8;
          return value;
        }
        throw malformed("unsupported simple value or float width");
      }
      default:
        throw malformed("unsupported major type");
    }
  }
}
