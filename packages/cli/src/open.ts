import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { DeaddropError, parseTarget, type BlobStore } from "@deaddrop-sync/core";
import { convexStore } from "@deaddrop-sync/store-convex";
import { folderStore } from "@deaddrop-sync/store-folder";
import { postgresStore } from "@deaddrop-sync/store-postgres";
import { s3Store } from "@deaddrop-sync/store-s3";
import { webdavStore } from "@deaddrop-sync/store-webdav";

export interface OpenStore {
  readonly store: BlobStore;
  /** The same for two ways to write the same place. May hold credentials: never show it. */
  readonly place: string;
  close(): Promise<void>;
}

export type Environment = Readonly<Record<string, string | undefined>>;

/**
 * Open the storage that `where` names: a connection URI, or the path of a
 * folder. Credentials come from environment variables that start with
 * `prefix`, so they end up in no shell history or process list.
 */
export function openStore(where: string, prefix: string, env: Environment): OpenStore {
  const optional = (name: string) => {
    const value = env[prefix + name] || undefined;
    // Such as a pasted line break. An HTTP client would refuse it, and print it.
    if (value !== undefined && /\p{Cc}/u.test(value)) throw new DeaddropError("DEADDROP_AUTH", `${prefix}${name} contains a line break or another control character`);
    return value;
  };
  const required = (name: string) => {
    const value = optional(name);
    if (value === undefined) throw new DeaddropError("DEADDROP_AUTH", `Set ${prefix}${name} in the environment`);
    return value;
  };
  const plain = (store: BlobStore, ...place: string[]): OpenStore => ({ store, place: JSON.stringify(place), async close() {} });
  const folder = (path: string) => plain(folderStore(path), "folder", realPath(path));

  // Two letters or more, so that a Windows drive is not taken for a scheme.
  if (!/^[a-z][a-z0-9+.-]+:/i.test(where)) return folder(resolve(where));
  const target = parseTarget(where);
  switch (target.kind) {
    case "folder":
      return folder(target.path);
    case "s3": {
      const sessionToken = optional("SESSION_TOKEN");
      return plain(s3Store({
        endpoint: target.endpoint, bucket: target.bucket, region: target.region, prefix: target.prefix,
        credentials: { accessKeyId: required("ACCESS_KEY_ID"), secretAccessKey: required("SECRET_ACCESS_KEY"), ...(sessionToken ? { sessionToken } : {}) },
      }), "s3", new URL(target.endpoint).href, target.bucket, target.prefix);
    }
    case "webdav": {
      const token = optional("TOKEN");
      const username = optional("USERNAME");
      // Some servers show each account its own files at the same URL.
      const account = token ?? username ?? "";
      const place = new URL(target.url).href.replace(/\/+$/, "");
      if (token) return plain(webdavStore({ url: target.url, headers: { authorization: `Bearer ${token}` } }), "webdav", place, account);
      // Without either, the server may still let anyone in.
      return plain(webdavStore({ url: target.url, ...(username ? { username, password: required("PASSWORD") } : {}) }), "webdav", place, account);
    }
    case "postgres": {
      const store = postgresStore({
        host: target.host, port: target.port, database: target.database, tls: target.tls,
        credentials: { user: required("USERNAME"), password: required("PASSWORD") },
      });
      const place = JSON.stringify(["postgres", target.host.toLowerCase(), target.port, target.database]);
      return { store, place, close: () => store.close() };
    }
    case "convex":
      return plain(convexStore({ url: target.url, syncKey: required("SYNC_KEY") }), "convex", new URL(target.url).href);
  }
}

/** With links followed, and in the case the disk has it. */
function realPath(path: string): string {
  try {
    return realpathSync.native(path);
  } catch {
    return resolve(path); // Not there yet.
  }
}
