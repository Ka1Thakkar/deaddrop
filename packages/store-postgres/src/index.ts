import pg from "pg";
import { DeaddropError, type BlobStore, type Watch } from "@deaddrop-sync/core";

export interface PostgresStoreOptions {
  readonly host: string;
  /** Default 5432. */
  readonly port?: number;
  readonly database: string;
  readonly credentials: { readonly user: string; readonly password: string };
  /** Require TLS with a verified certificate. Default true. */
  readonly tls?: boolean;
  /** PEM certificate of a private authority, for servers whose certificate no public one signed. */
  readonly ca?: string;
  /** Connections used for reads and writes; `watch` opens one more. Default 4. */
  readonly maxConnections?: number;
  /** Give up on a query after this long, so a silent server cannot hang a sync. Default 5 min, enough for a large file on a slow line. */
  readonly queryTimeoutMs?: number;
  /** Wait before the first attempt to restore a lost `watch` connection. It doubles up to a minute. Default 1 s. */
  readonly minReconnectMs?: number;
  /** Extra node-postgres settings, asked for once per connection. They win over the ones above. */
  readonly clientConfig?: () => pg.ClientConfig;
}

export interface PostgresStore extends BlobStore {
  /** Uses LISTEN, which transaction-mode poolers such as PgBouncer do not support: polling still works there. */
  readonly watch: Watch;
  /** End every connection, `watch` included. */
  close(): Promise<void>;
}

const CHANNEL = "deaddrop_objects";
const MAX_RECONNECT_MS = 60_000;
/**
 * A schema of its own keeps the table away from the app's, and from tools
 * that publish everything in `public`, such as Supabase's REST API. The "C"
 * collation lets the primary key serve prefix listings.
 */
const CREATE = `
  create schema if not exists deaddrop;
  create table if not exists deaddrop.objects (key text collate "C" primary key, bytes bytea not null)`;
const PUT = `
  with stored as (
    insert into deaddrop.objects (key, bytes) values ($1, $2)
    on conflict (key) do update set bytes = excluded.bytes
  ) select pg_notify('${CHANNEL}', $3)`;

/**
 * `BlobStore` in one Postgres table, holding the same files as every other
 * adapter. For Node and Electron: `pg` needs TCP sockets.
 */
export function postgresStore(options: PostgresStoreOptions): PostgresStore {
  /** Sent with each write, so `watch` can skip this store's own. */
  const origin = crypto.randomUUID();
  const config = (): pg.ClientConfig => ({
    host: options.host,
    port: options.port ?? 5432,
    database: options.database,
    user: options.credentials.user,
    password: options.credentials.password,
    ssl: options.tls === false ? false : { rejectUnauthorized: true, ...(options.ca === undefined ? {} : { ca: options.ca }) },
    connectionTimeoutMillis: 15_000,
    query_timeout: options.queryTimeoutMs ?? 300_000,
    keepAlive: true,
    ...options.clientConfig?.(),
  });
  const pool = new pg.Pool({
    max: options.maxConnections ?? 4,
    Client: class extends pg.Client {
      constructor() { super(config()); }
    },
  });
  // An idle connection that drops is replaced on next use; without a listener it would end the process.
  pool.on("error", () => {});
  const watchers = new Set<() => Promise<void>>();
  let closed: Promise<void> | undefined;

  async function query<R extends pg.QueryResultRow>(sql: string, params: unknown[]): Promise<R[]> {
    return (await pool.query<R>(sql, params)).rows;
  }

  /** Run a read or delete; before the first write there is no table, so there is nothing to find. */
  async function find<R extends pg.QueryResultRow>(sql: string, params: unknown[]): Promise<R[]> {
    try {
      return await query<R>(sql, params);
    } catch (error) {
      if (isMissingTable(error)) return [];
      throw coded(error);
    }
  }

  return {
    async put(key, bytes) {
      const params = [key, bytes, origin];
      try {
        await query(PUT, params);
      } catch (error) {
        if (!isMissingTable(error)) throw coded(error);
        try {
          await pool.query(CREATE).catch((failure: unknown) => {
            if (!isLostCreateRace(failure)) throw failure;
          });
          await query(PUT, params);
        } catch (failure) {
          throw coded(failure);
        }
      }
    },
    async get(key) {
      const [row] = await find<{ bytes: Uint8Array }>("select bytes from deaddrop.objects where key = $1", [key]);
      return row && new Uint8Array(row.bytes);
    },
    async list(prefix) {
      return (await find<{ key: string }>("select key from deaddrop.objects where key ^@ $1", [prefix])).map((row) => row.key);
    },
    async delete(key) {
      await find("delete from deaddrop.objects where key = $1", [key]);
    },
    watch(onChange) {
      if (closed) throw new DeaddropError("DEADDROP_STORAGE", "This Postgres store is closed");
      const stop = listen(config, origin, options.minReconnectMs ?? 1_000, onChange);
      watchers.add(stop);
      return () => {
        watchers.delete(stop);
        void stop();
      };
    },
    close() {
      closed ??= Promise.all([pool.end(), ...[...watchers].map((stop) => stop())]).then(() => { watchers.clear(); });
      return closed;
    },
  };
}

/** Keep one connection listening until stopped, reconnecting with backoff when it drops. */
function listen(config: () => pg.ClientConfig, origin: string, minReconnectMs: number, onChange: () => void): () => Promise<void> {
  let stopped = false;
  let failures = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let current: pg.Client | undefined;

  const end = async (client: pg.Client) => { await client.end().catch(() => {}); };

  function connect(): void {
    const client = new pg.Client(config());
    current = client;
    let lost = false;
    const reconnect = () => {
      if (lost || stopped) return;
      lost = true;
      void end(client);
      const wait = Math.min(MAX_RECONNECT_MS, minReconnectMs * 2 ** Math.min(failures, 16));
      failures += 1;
      // Between half and all of the wait, so devices cut off together do not return together.
      timer = setTimeout(connect, wait / 2 + Math.random() * (wait / 2));
    };
    client.on("error", reconnect);
    client.on("end", reconnect);
    client.on("notification", (message) => {
      if (!stopped && message.channel === CHANNEL && message.payload !== origin) onChange();
    });
    client.connect().then(() => client.query(`listen ${CHANNEL}`)).then(() => {
      if (stopped || lost) return;
      failures = 0;
      // Anything written while nobody was listening went unannounced.
      onChange();
    }).catch(reconnect);
  }

  connect();
  return async () => {
    stopped = true;
    clearTimeout(timer);
    if (current) await end(current);
  };
}

/**
 * The SQLSTATE of an error the server reported, or undefined for any other.
 * Told apart by its fields, since `instanceof` fails when an app holds two copies of `pg`.
 */
function sqlState(error: unknown): string | undefined {
  const { severity, code } = (error ?? {}) as { severity?: unknown; code?: unknown };
  return typeof severity === "string" && typeof code === "string" ? code : undefined;
}

function isMissingTable(error: unknown): boolean {
  return sqlState(error) === "42P01";
}

/** `if not exists` can still fail when two connections create the same thing at once. */
function isLostCreateRace(error: unknown): boolean {
  return ["23505", "42P06", "42P07"].includes(sqlState(error) ?? "");
}

function coded(error: unknown): DeaddropError {
  const message = `Postgres failed: ${error instanceof Error ? error.message : String(error)}`;
  const state = sqlState(error);
  if (state !== undefined) {
    // 28: login refused. 42501: the role lacks a privilege.
    if (state.startsWith("28") || state === "42501") return new DeaddropError("DEADDROP_AUTH", message);
    // 08 connection, 40 rolled back, 53 out of resources, 55P03 lock wait, 57 shutting down or cancelled.
    if (/^(08|40|53|57)/.test(state) || state === "55P03") return new DeaddropError("DEADDROP_UNREACHABLE", message);
    return new DeaddropError("DEADDROP_STORAGE", message);
  }
  // Not from the server: the connection failed. Retrying helps, unless TLS could not be agreed.
  // A connection reset during the handshake mentions TLS too, but is a network failure.
  const code = String((error as NodeJS.ErrnoException | undefined)?.code ?? "");
  const network = /^E[A-Z]+$/.test(code) && code !== "EPROTO";
  return new DeaddropError(!network && /SSL|TLS|CERT/i.test(`${code} ${message}`) ? "DEADDROP_STORAGE" : "DEADDROP_UNREACHABLE", message);
}
