import { resolve } from "node:path";
import { ByobError, parseTarget, type BlobStore } from "@byob-sync/core";
import { convexStore } from "@byob-sync/store-convex";
import { folderStore } from "@byob-sync/store-folder";
import { postgresStore } from "@byob-sync/store-postgres";
import { s3Store } from "@byob-sync/store-s3";
import { webdavStore } from "@byob-sync/store-webdav";

export interface OpenStore {
  readonly store: BlobStore;
  close(): Promise<void>;
}

export type Environment = Readonly<Record<string, string | undefined>>;

/**
 * Open the storage that `where` names: a connection URI, or the path of a
 * folder. Credentials come from environment variables that start with
 * `prefix`, so they end up in no shell history or process list.
 */
export function openStore(where: string, prefix: string, env: Environment): OpenStore {
  const optional = (name: string) => env[prefix + name] || undefined;
  const required = (name: string) => {
    const value = optional(name);
    if (value === undefined) throw new ByobError("BYOB_AUTH", `Set ${prefix}${name} in the environment`);
    return value;
  };
  const plain = (store: BlobStore): OpenStore => ({ store, async close() {} });

  // Two letters or more, so that a Windows drive is not taken for a scheme.
  if (!/^[a-z][a-z0-9+.-]+:/i.test(where)) return plain(folderStore(resolve(where)));
  const target = parseTarget(where);
  switch (target.kind) {
    case "folder":
      return plain(folderStore(target.path));
    case "s3": {
      const sessionToken = optional("SESSION_TOKEN");
      return plain(s3Store({
        endpoint: target.endpoint, bucket: target.bucket, region: target.region, prefix: target.prefix,
        credentials: { accessKeyId: required("ACCESS_KEY_ID"), secretAccessKey: required("SECRET_ACCESS_KEY"), ...(sessionToken ? { sessionToken } : {}) },
      }));
    }
    case "webdav": {
      const token = optional("TOKEN");
      const username = optional("USERNAME");
      if (token) return plain(webdavStore({ url: target.url, headers: { authorization: `Bearer ${token}` } }));
      // Without either, the server may still let anyone in.
      return plain(webdavStore({ url: target.url, ...(username ? { username, password: required("PASSWORD") } : {}) }));
    }
    case "postgres": {
      const store = postgresStore({
        host: target.host, port: target.port, database: target.database, tls: target.tls,
        credentials: { user: required("USERNAME"), password: required("PASSWORD") },
      });
      return { store, close: () => store.close() };
    }
    case "convex":
      return plain(convexStore({ url: target.url, syncKey: required("SYNC_KEY") }));
  }
}
