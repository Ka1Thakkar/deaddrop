import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import type { SqlDriver, SqlRow, SqlValue } from "@deaddrop-sync/core";

/**
 * `SqlDriver` over the app's own `node:sqlite` connection. Integers are read as
 * `bigint` so INTEGER and REAL values keep their storage class.
 */
export function nodeSqliteDriver(database: DatabaseSync): SqlDriver {
  let inTransaction = false;
  const prepare = (sql: string) => {
    const statement = database.prepare(sql);
    statement.setReadBigInts(true);
    return statement;
  };
  return {
    async exec(sql) {
      database.exec(sql);
    },
    async all(sql, params = []) {
      return prepare(sql).all(...(params as SQLInputValue[])) as unknown as SqlRow[];
    },
    async run(sql, params = []) {
      const result = prepare(sql).run(...(params as SQLInputValue[]));
      return { changes: Number(result.changes) };
    },
    async transaction<T>(fn: () => Promise<T>): Promise<T> {
      if (inTransaction) throw new Error("deaddrop: nested transactions are not supported");
      inTransaction = true;
      database.exec("BEGIN IMMEDIATE");
      try {
        const result = await fn();
        database.exec("COMMIT");
        return result;
      } catch (error) {
        if (database.isTransaction) database.exec("ROLLBACK");
        throw error;
      } finally {
        inTransaction = false;
      }
    },
  };
}

export type { SqlValue };
