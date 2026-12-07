/**
 * Every effect the core needs goes through one of these ports. The core never
 * touches files, the network, the clock, or randomness directly, which is what
 * lets the simulator drive the real engine deterministically.
 */

/** SQLite's five storage classes. Integers are always `bigint`. */
export type SqlValue = null | bigint | number | string | Uint8Array;

export type SqlRow = Record<string, SqlValue>;

/**
 * The app's own SQLite connection. byob-sync never opens a second SQLite
 * library in the process: two copies of SQLite break its POSIX advisory locks.
 *
 * Drivers must return INTEGER values as `bigint` and REAL values as `number`
 * so values round-trip without losing their storage class.
 */
export interface SqlDriver {
  exec(sql: string): Promise<void>;
  all(sql: string, params?: readonly SqlValue[]): Promise<SqlRow[]>;
  run(sql: string, params?: readonly SqlValue[]): Promise<{ readonly changes: number }>;
  /** Run `fn` in one transaction; roll back and rethrow if it throws. Not reentrant. */
  transaction<T>(fn: () => Promise<T>): Promise<T>;
}

/**
 * Dumb storage. byob-sync assumes no atomic rename, no compare-and-swap, no
 * read-after-write or list-after-write consistency, and that a reader may see
 * a partially written object.
 */
export interface BlobStore {
  put(key: string, bytes: Uint8Array): Promise<void>;
  /** `undefined` when the key is absent (or not yet visible). */
  get(key: string): Promise<Uint8Array | undefined>;
  /** Every key under `prefix`, recursively, in any order. */
  list(prefix: string): Promise<string[]>;
  delete(key: string): Promise<void>;
}

export interface Clock {
  /** Physical wall-clock time in milliseconds since the Unix epoch. */
  now(): number;
}

export interface Random {
  /** `length` cryptographically random bytes (the simulator uses a seeded PRNG). */
  bytes(length: number): Uint8Array;
}
