import { ConvexClient, ConvexHttpClient } from "convex/browser";
import { makeFunctionReference } from "convex/server";
import { ConvexError } from "convex/values";
import { DeaddropError, type BlobStore, type DeaddropErrorCode, type Watch } from "@deaddrop-sync/core";
import type { StoreFunctions } from "./api.ts";

export interface ConvexStoreOptions {
  /** Deployment URL, such as `https://happy-otter-123.convex.cloud`. */
  readonly url: string;
  /** The deployment's `DEADDROP_SYNC_KEY`. */
  readonly syncKey: string;
  /** The file in the deployment's `convex/` folder that exports `deaddropFunctions`. Default `deaddrop`. */
  readonly module?: string;
  /** Defaults to the global `fetch`. */
  readonly fetch?: typeof fetch;
  /** Opens the live connection behind `watch`. Defaults to Convex's WebSocket client. */
  readonly connect?: () => Pick<ConvexClient, "onUpdate" | "close">;
}

export interface ConvexStore extends BlobStore {
  readonly watch: Watch;
}

/** Below Convex's 1 MiB document limit, with room for the other fields. */
const CHUNK_BYTES = 1_000_000;
const READ_ATTEMPTS = 3;
/** Convex's HTTP status for an error the function itself threw. */
const FUNCTION_FAILED = 560;
const CODES: readonly string[] = ["DEADDROP_AUTH", "DEADDROP_STORAGE"] satisfies DeaddropErrorCode[];

/**
 * `BlobStore` in the user's own Convex deployment, holding the same files as
 * every other adapter. The deployment needs the component in this package.
 *
 * Reads and writes go over HTTP, so they fail when offline: Convex's
 * WebSocket client would hold them until the connection returns, and a sync
 * would hang instead of backing off.
 */
export function convexStore(options: ConvexStoreOptions): ConvexStore {
  const { syncKey } = options;
  const module = options.module ?? "deaddrop";
  const doFetch = options.fetch ?? ((input, init) => fetch(input, init));
  const http = new ConvexHttpClient(options.url, {
    // The check only accepts Convex's own domains and ports, not every self-hosted one.
    skipConvexDeploymentUrlCheck: true,
    logger: false,
    fetch: async (input, init) => {
      let response: Response;
      try {
        const answer = await doFetch(input, init);
        // Read the body here, so an answer cut off halfway is known to be a network failure.
        response = new Response(await answer.arrayBuffer(), { status: answer.status, headers: answer.headers });
      } catch (error) {
        throw new DeaddropError("DEADDROP_UNREACHABLE", `Convex request failed: ${error instanceof Error ? error.message : String(error)}`);
      }
      if (response.status === 429 || (response.status >= 500 && response.status !== FUNCTION_FAILED)) {
        throw new DeaddropError("DEADDROP_UNREACHABLE", `Convex answered ${response.status}`);
      }
      return response;
    },
  });

  const name = (fn: keyof StoreFunctions<"public", Record<never, never>>) => `${module}:${fn}`;
  type Api = StoreFunctions<"public", { syncKey: string }>;
  const mutate = <F extends "put" | "begin" | "append" | "commit" | "remove">(fn: F, args: Omit<Api[F]["_args"], "syncKey">): Promise<Api[F]["_returnType"]> =>
    // Convex runs one mutation at a time per client unless told otherwise.
    coded(http.mutation(makeFunctionReference<"mutation">(name(fn)), { ...args, syncKey }, { skipQueue: true }));
  const read = <F extends "get" | "chunk" | "list">(fn: F, args: Omit<Api[F]["_args"], "syncKey">): Promise<Api[F]["_returnType"]> =>
    coded(http.query(makeFunctionReference<"query">(name(fn)), { ...args, syncKey }));

  return {
    async put(key, bytes) {
      if (bytes.length <= CHUNK_BYTES) {
        await mutate("put", { key, bytes: toBuffer(bytes) });
        return;
      }
      const object = await mutate("begin", {});
      for (let index = 0; index * CHUNK_BYTES < bytes.length; index += 1) {
        await mutate("append", { object, index, bytes: toBuffer(bytes.subarray(index * CHUNK_BYTES, (index + 1) * CHUNK_BYTES)) });
      }
      await mutate("commit", { object, key, size: bytes.length });
    },
    async get(key) {
      // A file replaced halfway through is read again from the start.
      for (let attempt = 0; attempt < READ_ATTEMPTS; attempt += 1) {
        const found = await read("get", { key });
        if (!found) return undefined;
        const bytes = new Uint8Array(found.size);
        bytes.set(new Uint8Array(found.first));
        let offset = found.first.byteLength;
        let index = 1;
        for (; index < found.chunks; index += 1) {
          const chunk = await read("chunk", { object: found.object, index });
          if (!chunk) break;
          bytes.set(new Uint8Array(chunk), offset);
          offset += chunk.byteLength;
        }
        if (index === found.chunks) return bytes;
      }
      throw new DeaddropError("DEADDROP_UNREACHABLE", "A file on Convex kept changing while it was read");
    },
    async list(prefix) {
      const keys: string[] = [];
      let after: string | null = null;
      do {
        const page: { keys: string[]; next: string | null } = await read("list", { prefix, ...(after === null ? {} : { after }) });
        for (const key of page.keys) keys.push(key);
        after = page.next;
      } while (after !== null);
      return keys;
    },
    async delete(key) {
      await mutate("remove", { key });
    },
    watch(onChange) {
      const client = options.connect?.()
        ?? new ConvexClient(options.url, { skipConvexDeploymentUrlCheck: true, unsavedChangesWarning: false, logger: false });
      let stopped = false;
      // Called with the current value first, then after every write, and again after reconnecting.
      // A refused key is reported by the next sync, so there is nothing to do with an error here.
      const unsubscribe = client.onUpdate(
        makeFunctionReference<"query">(name("latest")), { syncKey }, () => { if (!stopped) onChange(); }, () => {},
      );
      return () => {
        if (stopped) return;
        stopped = true;
        unsubscribe();
        void client.close();
      };
    },
  };
}

/** Convex takes an ArrayBuffer; a view may cover only part of its buffer. */
function toBuffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.slice().buffer;
}

async function coded<T>(call: Promise<T>): Promise<T> {
  try {
    return await call;
  } catch (error) {
    if (error instanceof DeaddropError) throw error;
    const data: unknown = error instanceof ConvexError ? error.data : undefined;
    const { code, message } = (typeof data === "object" && data !== null ? data : {}) as { code?: unknown; message?: unknown };
    if (typeof code === "string" && CODES.includes(code)) throw new DeaddropError(code as DeaddropErrorCode, `Convex refused: ${String(message)}`);
    throw new DeaddropError("DEADDROP_STORAGE", `Convex failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}
