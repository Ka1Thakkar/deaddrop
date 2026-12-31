import { DatabaseSync } from "node:sqlite";
import { describeSqlDriver } from "@deaddrop-sync/conformance";
import { nodeSqliteDriver } from "@deaddrop-sync/driver-node-sqlite";

describeSqlDriver("node:sqlite", () => {
  const database = new DatabaseSync(":memory:");
  return { driver: nodeSqliteDriver(database), close: () => database.close() };
});
