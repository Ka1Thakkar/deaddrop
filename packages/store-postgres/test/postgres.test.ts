import { afterEach, describe, expect, it } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import { createPgConfig } from "@electric-sql/pglite/node-postgres";
import { createServer, type AddressInfo, type Socket } from "node:net";
import type { ClientConfig } from "pg";
import { DeaddropError, validateTarget } from "@deaddrop-sync/core";
import { describeBlobStore } from "@deaddrop-sync/conformance";
import { postgresStore, type PostgresStoreOptions } from "@deaddrop-sync/store-postgres";

/**
 * The real `pg` client on PGlite, which is Postgres compiled to WebAssembly.
 * The SQL and its results are real. The network, TLS and login are skipped,
 * and PGlite has one session, so every client here shares it and must take
 * turns: a test lets one exchange finish before it starts the next.
 */
const target = { host: "db.invalid", database: "notes", credentials: { user: "me", password: "pw" } } as const;

function overPglite(db: PGlite, options: Partial<PostgresStoreOptions> = {}) {
  return postgresStore({ ...target, maxConnections: 1, clientConfig: () => sharedSession(db), ...options });
}

/**
 * Real Postgres sends a notification to the connection that ran LISTEN.
 * PGlite reports it to whichever one spoke last, so pass it to all of them.
 */
function sharedSession(db: PGlite): ClientConfig {
  const config = createPgConfig(db);
  const { connection } = config;
  const emit = connection.emit.bind(connection);
  connection.emit = (event, ...args) => (event === "notification" ? true : emit(event, ...args));
  const stop = db.onNotification((channel, payload) => { emit("notification", { channel, payload, processId: 0 }); });
  const end = connection.end.bind(connection);
  connection.end = () => { stop(); end(); };
  return { connection } as ClientConfig;
}

const code = async (promise: Promise<unknown>) => {
  try { await promise; } catch (error) { return error instanceof DeaddropError ? error.code : `not coded: ${String(error)}`; }
  return "no error";
};
/** Long enough for a client that is hanging up to finish with the shared session. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 50));
async function until(check: () => boolean): Promise<void> {
  for (const deadline = Date.now() + 5_000; !check(); await new Promise((resolve) => setTimeout(resolve, 5))) {
    if (Date.now() > deadline) throw new Error("timed out");
  }
}

describeBlobStore("postgres (PGlite)", async () => {
  const db = new PGlite();
  const store = overPglite(db);
  return { store, cleanup: async () => { await store.close(); await db.close(); } };
});

describe("postgresStore", () => {
  const cleanups: (() => Promise<unknown>)[] = [];
  afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
  const database = () => {
    const db = new PGlite();
    cleanups.push(async () => { await settle(); await db.close(); });
    return db;
  };
  const open = (db: PGlite, options: Partial<PostgresStoreOptions> = {}) => {
    const store = overPglite(db, options);
    cleanups.push(() => store.close());
    return store;
  };
  const tables = async (db: PGlite) =>
    (await db.query("select 1 from information_schema.tables where table_schema = 'deaddrop'")).rows.length;

  it("creates its table on the first write, never on a read", async () => {
    const db = database();
    const store = open(db);
    expect(await store.get("a")).toBeUndefined();
    expect(await store.list("")).toEqual([]);
    await store.delete("a");
    expect(await tables(db)).toBe(0);
    await store.put("a", new Uint8Array([1]));
    expect(await tables(db)).toBe(1);
  });

  it("works for a role that may use the table but not create anything", async () => {
    const db = database();
    await open(db).put("a", new Uint8Array([1]));
    await db.exec("create role limited; grant usage on schema deaddrop to limited; grant select, insert, update, delete on deaddrop.objects to limited; set role limited;");
    const store = open(db);
    await store.put("a", new Uint8Array([2]));
    expect(await store.get("a")).toEqual(new Uint8Array([2]));
  });

  it("treats LIKE wildcards in a prefix as plain characters", async () => {
    const store = open(database());
    for (const key of ["a_b/1", "axb/1", "a%/1", "A_b/1"]) await store.put(key, new Uint8Array([1]));
    expect(await store.list("a_b/")).toEqual(["a_b/1"]);
    expect(await store.list("a%")).toEqual(["a%/1"]);
  });

  it("tells other devices about a write, and does not echo a device's own", async () => {
    const db = database();
    const [mine, theirs] = [open(db), open(db)];
    let [heardByMe, heardByThem] = [0, 0];
    // Each is told once when it starts listening, since a write may have come just before.
    mine.watch(() => { heardByMe += 1; });
    await until(() => heardByMe === 1);
    const unwatch = theirs.watch(() => { heardByThem += 1; });
    await until(() => heardByThem === 1);
    await mine.put("a", new Uint8Array([1]));
    await until(() => heardByThem === 2);
    expect(heardByMe).toBe(1);
    unwatch();
    await mine.put("b", new Uint8Array([1]));
    await settle();
    expect(heardByThem).toBe(2);
  });

  it("listens again after losing its connection, and reports a possible change", async () => {
    const db = database();
    const connections: { emit(event: string, error: Error): boolean }[] = [];
    const store = open(db, {
      minReconnectMs: 1,
      clientConfig: () => {
        const config = sharedSession(db);
        connections.push((config as unknown as { connection: (typeof connections)[number] }).connection);
        return config;
      },
    });
    let heard = 0;
    store.watch(() => { heard += 1; });
    await until(() => heard === 1);
    const before = connections.length;
    connections.at(-1)!.emit("error", new Error("Connection terminated unexpectedly"));
    await until(() => heard === 2);
    expect(connections.length).toBe(before + 1);
  });

  it("codes failures by whether credentials, the network or the setup is at fault", async () => {
    const db = database();
    const store = open(db);
    await store.put("a", new Uint8Array([1]));
    await db.exec("create role nobody; set role nobody;");
    expect(await code(store.get("a"))).toBe("DEADDROP_AUTH");
    await settle();
    await db.exec("reset role; drop table deaddrop.objects; create table deaddrop.objects (wrong int);");
    expect(await code(store.get("a"))).toBe("DEADDROP_STORAGE");
  });

  it("reports a server that cannot be reached, or that hangs up, as DEADDROP_UNREACHABLE", async () => {
    const server = createServer((socket) => { socket.on("error", () => {}); socket.destroy(); });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    const store = postgresStore({ ...target, host: "127.0.0.1", port, tls: false });
    cleanups.push(() => store.close());
    expect(await code(store.get("a"))).toBe("DEADDROP_UNREACHABLE");
    await new Promise((resolve) => server.close(resolve));
    expect(await code(store.list(""))).toBe("DEADDROP_UNREACHABLE");
  });

  it("refuses to continue in plaintext when the server offers no TLS", async () => {
    // A Postgres server answers a TLS request with S or N.
    const server = createServer((socket) => { socket.on("error", () => {}); socket.once("data", () => socket.write("N")); });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => new Promise((resolve) => server.close(resolve)));
    const store = postgresStore({ ...target, host: "127.0.0.1", port: (server.address() as AddressInfo).port });
    cleanups.push(() => store.close());
    expect(await code(store.get("a"))).toBe("DEADDROP_STORAGE");
  });

  it("passes the setup screen's probe", async () => {
    const report = await validateTarget({ store: open(database()), random: { bytes: (length) => crypto.getRandomValues(new Uint8Array(length)) } });
    expect(report).toEqual({ readAfterWrite: true, listAfterWrite: true, deleteVisible: true });
  });

  /** A server on localhost that handles each connection with `serve`. */
  const listening = async (serve: (socket: Socket) => void) => {
    const sockets = new Set<Socket>();
    const server = createServer((socket) => { sockets.add(socket); socket.on("error", () => {}); serve(socket); });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => new Promise((resolve) => { for (const socket of sockets) socket.destroy(); server.close(resolve); }));
    return (server.address() as AddressInfo).port;
  };

  it("reports a connection dropped during the TLS handshake as DEADDROP_UNREACHABLE", async () => {
    const port = await listening((socket) => { socket.once("data", () => { socket.write("S"); socket.once("data", () => socket.destroy()); }); });
    const store = postgresStore({ ...target, host: "127.0.0.1", port });
    cleanups.push(() => store.close());
    expect(await code(store.get("a"))).toBe("DEADDROP_UNREACHABLE");
  });

  it("gives up on a query the server never answers", async () => {
    // AuthenticationOk, then ReadyForQuery, then silence.
    const port = await listening((socket) => { socket.once("data", () => socket.write(Buffer.from([0x52, 0, 0, 0, 8, 0, 0, 0, 0, 0x5a, 0, 0, 0, 5, 0x49]))); });
    const store = postgresStore({ ...target, host: "127.0.0.1", port, tls: false, queryTimeoutMs: 50 });
    cleanups.push(() => store.close());
    expect(await code(store.get("a"))).toBe("DEADDROP_UNREACHABLE");
  });

  it("can be closed twice, and does not start watching afterwards", async () => {
    const store = open(database());
    await store.close();
    await store.close();
    expect(() => store.watch(() => {})).toThrow(DeaddropError);
  });
});
