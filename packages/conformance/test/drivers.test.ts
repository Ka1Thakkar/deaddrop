import { DatabaseSync } from "node:sqlite";
import { describeSqlDriver } from "@byob-sync/conformance";
import { nodeSqliteDriver } from "@byob-sync/driver-node-sqlite";

describeSqlDriver("node:sqlite", () => {
  const database = new DatabaseSync(":memory:");
  return { driver: nodeSqliteDriver(database), close: () => database.close() };
});
