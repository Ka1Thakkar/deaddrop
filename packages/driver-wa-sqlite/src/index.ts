import type { SqlDriver, SqlRow, SqlValue } from "@byob-sync/core";

/** The parts of wa-sqlite's API the driver uses: what `SQLite.Factory(module)` returns. */
export interface WaSqliteApi {
  statements(db: number, sql: string): AsyncIterable<number>;
  bind_parameter_count(statement: number): number;
  bind_blob(statement: number, index: number, value: Uint8Array): number;
  bind_double(statement: number, index: number, value: number): number;
  bind_int64(statement: number, index: number, value: bigint): number;
  bind_null(statement: number, index: number): number;
  bind_text(statement: number, index: number, value: string): number;
  changes(db: number): number;
  column_blob(statement: number, index: number): Uint8Array;
  column_count(statement: number): number;
  column_double(statement: number, index: number): number;
  column_int64(statement: number, index: number): bigint;
  column_name(statement: number, index: number): string;
  column_text(statement: number, index: number): string | null;
  column_type(statement: number, index: number): number;
  get_autocommit(db: number): number;
  step(statement: number): Promise<number>;
}

/** The part of the Emscripten module the driver uses. */
export interface WaSqliteModule {
  _sqlite3_bind_zeroblob(statement: number, index: number, length: number): number;
}

const ROW = 100;
const INTEGER = 1;
const FLOAT = 2;
const TEXT = 3;
const BLOB = 4;

/**
 * Share one open wa-sqlite connection between byob-sync and the app. Each call
 * of the returned function gives a separate `SqlDriver`:
 *
 *     const connect = shareConnection(sqlite3, module, db);
 *     const engine = await openSync({ db: connect(), ... });
 *     const app = connect();
 *
 * wa-sqlite pauses between statements, so two users of one connection can cut
 * into each other's work. Here they take turns: while one driver runs a
 * statement or a transaction, the others wait. For that to hold, every
 * statement on the connection must go through a driver from this function.
 *
 * Statements on one driver join its open transaction. Parts of the app that
 * may run at the same time should each use a driver of their own. Inside a
 * transaction, awaiting another driver of the same connection never returns.
 */
export function shareConnection(sqlite3: WaSqliteApi, module: WaSqliteModule, db: number): () => SqlDriver {
  const connection = queue();

  function bind(statement: number, index: number, value: SqlValue): number {
    if (value === null) return sqlite3.bind_null(statement, index);
    if (typeof value === "bigint") return sqlite3.bind_int64(statement, index, value);
    // Not `sqlite3.bind`: it stores a whole REAL, such as 1.0, as an INTEGER.
    if (typeof value === "number") return sqlite3.bind_double(statement, index, value);
    if (typeof value === "string") return sqlite3.bind_text(statement, index, value);
    // wa-sqlite would bind an empty blob as NULL.
    return value.byteLength === 0 ? module._sqlite3_bind_zeroblob(statement, index, 0) : sqlite3.bind_blob(statement, index, value);
  }

  function read(statement: number, index: number): SqlValue {
    switch (sqlite3.column_type(statement, index)) {
      case INTEGER: return sqlite3.column_int64(statement, index);
      case FLOAT: return sqlite3.column_double(statement, index);
      case TEXT: return sqlite3.column_text(statement, index);
      // A copy: the original is a view of memory SQLite reuses.
      case BLOB: return sqlite3.column_blob(statement, index).slice();
      default: return null;
    }
  }

  async function execute(sql: string, params: readonly SqlValue[], rows?: SqlRow[]): Promise<void> {
    for await (const statement of sqlite3.statements(db, sql)) {
      const count = sqlite3.bind_parameter_count(statement);
      if (count !== params.length) throw new Error(`byob-sync: the statement takes ${count} parameters, not ${params.length}`);
      for (const [index, value] of params.entries()) {
        const code = bind(statement, index + 1, value);
        if (code !== 0) throw new Error(`byob-sync: SQLite refused parameter ${index + 1} (code ${code})`);
      }
      let names: string[] | undefined;
      while ((await sqlite3.step(statement)) === ROW) {
        if (!rows) continue;
        names ??= Array.from({ length: sqlite3.column_count(statement) }, (_, index) => sqlite3.column_name(statement, index));
        rows.push(Object.fromEntries(names.map((name, index) => [name, read(statement, index)])));
      }
    }
  }

  return () => {
    /** Takes turns among this driver's own statements while it holds the connection. */
    let transaction: Queue | undefined;
    const turn = <T>(work: () => Promise<T>): Promise<T> => (transaction ?? connection)(work);
    return {
      exec: (sql) => turn(() => execute(sql, [])),
      all: (sql, params = []) => turn(async () => {
        const rows: SqlRow[] = [];
        await execute(sql, params, rows);
        return rows;
      }),
      run: (sql, params = []) => turn(async () => {
        await execute(sql, params);
        return { changes: sqlite3.changes(db) };
      }),
      async transaction<T>(fn: () => Promise<T>): Promise<T> {
        if (transaction) throw new Error("byob-sync: nested transactions are not supported");
        return connection(async () => {
          if (transaction) throw new Error("byob-sync: nested transactions are not supported");
          await execute("BEGIN IMMEDIATE", []);
          const statements = queue();
          transaction = statements;
          const rollback = async () => { if (sqlite3.get_autocommit(db) === 0) await execute("ROLLBACK", []); };
          const end = (work: () => Promise<void>) => {
            const ended = statements(work);
            // Whatever comes from now on is not part of the transaction.
            transaction = undefined;
            return ended;
          };
          let result: T;
          try {
            result = await fn();
          } catch (error) {
            await end(rollback);
            throw error;
          }
          try {
            // Fails if SQLite has already rolled back on its own.
            await end(() => execute("COMMIT", []));
          } catch (error) {
            await rollback();
            throw error;
          }
          return result;
        });
      },
    };
  };
}

type Queue = <T>(work: () => Promise<T>) => Promise<T>;

/** Runs one piece of work at a time, in order. A failure does not stop the next. */
function queue(): Queue {
  let last: Promise<unknown> = Promise.resolve();
  return (work) => {
    const done = last.then(work);
    last = done.catch(() => undefined);
    return done;
  };
}
