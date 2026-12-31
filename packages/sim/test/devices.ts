import { DatabaseSync } from "node:sqlite";
import { openSync, type BlobStore, type Schema, type SyncOptions } from "@deaddrop-sync/core";
import { nodeSqliteDriver } from "@deaddrop-sync/driver-node-sqlite";
import { Prng } from "@deaddrop-sync/sim";

export function memoryStore(): BlobStore & { files: Map<string, Uint8Array> } {
  const files = new Map<string, Uint8Array>();
  return {
    files,
    async put(key, bytes) { files.set(key, bytes); },
    async get(key) { return files.get(key); },
    async list(prefix) { return [...files.keys()].filter((key) => key.startsWith(prefix)); },
    async delete(key) { files.delete(key); },
  };
}

let seed = 1_000;

/** A device with its own clock, which every edit advances by one second unless the test sets it. */
export async function openDevice(store: BlobStore, schema: Schema, ddl: string, options: Partial<SyncOptions> = {}, database = new DatabaseSync(":memory:")) {
  if (ddl) database.exec(ddl);
  const open = (nextSchema: Schema) =>
    openSync({ db: nodeSqliteDriver(database), store, schema: nextSchema, dataset: "policies", random: new Prng(seed++), ...options });
  let engine = await open(schema);
  return {
    database,
    get engine() { return engine; },
    /** Set this device's clock, in seconds, then run an app statement. */
    at(seconds: number, sql: string) {
      database.exec(`UPDATE deaddrop_site SET clock_ms = ${1_000_000 + seconds * 1000}`);
      database.exec(sql);
    },
    async upgrade(nextSchema: Schema, migration = "") {
      if (migration) database.exec(migration);
      engine = await open(nextSchema);
    },
    rows(sql: string) { return database.prepare(sql).all().map((row) => Object.values(row)); },
  };
}

type Device = Awaited<ReturnType<typeof openDevice>>;

export async function settle(...devices: readonly Device[]): Promise<void> {
  for (let round = 0; round < 3; round += 1) for (const device of devices) await device.engine.sync();
}
