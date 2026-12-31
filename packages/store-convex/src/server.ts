import { mutationGeneric, queryGeneric } from "convex/server";
import { ConvexError, v } from "convex/values";
import type { StoreFunctions } from "./api.ts";

/** The installed component, `components.deaddrop`. */
export type DeaddropComponent = { objects: StoreFunctions<"internal", Record<never, never>> };

/** 32 characters is the floor; `openssl rand -base64 32` gives 44. */
const MIN_KEY_LENGTH = 32;
const MAX_KEY_LENGTH = 512;

/**
 * The public functions a device calls, each of which checks the sync key
 * first. Export them all from `convex/deaddrop.ts`:
 *
 *     export const { put, begin, append, commit, remove, get, chunk, list, latest } =
 *       deaddropFunctions(components.deaddrop);
 */
export function deaddropFunctions(component: DeaddropComponent) {
  const { objects } = component;
  const syncKey = v.string();
  return {
    put: mutationGeneric({
      args: { syncKey, key: v.string(), bytes: v.bytes() },
      handler: async (ctx, { syncKey, ...args }): Promise<null> => {
        await requireSyncKey(syncKey);
        return ctx.runMutation(objects.put, args);
      },
    }),
    begin: mutationGeneric({
      args: { syncKey },
      handler: async (ctx, { syncKey }): Promise<string> => {
        await requireSyncKey(syncKey);
        return ctx.runMutation(objects.begin, {});
      },
    }),
    append: mutationGeneric({
      args: { syncKey, object: v.string(), index: v.number(), bytes: v.bytes() },
      handler: async (ctx, { syncKey, ...args }): Promise<null> => {
        await requireSyncKey(syncKey);
        return ctx.runMutation(objects.append, args);
      },
    }),
    commit: mutationGeneric({
      args: { syncKey, object: v.string(), key: v.string(), size: v.number() },
      handler: async (ctx, { syncKey, ...args }): Promise<null> => {
        await requireSyncKey(syncKey);
        return ctx.runMutation(objects.commit, args);
      },
    }),
    remove: mutationGeneric({
      args: { syncKey, key: v.string() },
      handler: async (ctx, { syncKey, ...args }): Promise<null> => {
        await requireSyncKey(syncKey);
        return ctx.runMutation(objects.remove, args);
      },
    }),
    get: queryGeneric({
      args: { syncKey, key: v.string() },
      handler: async (ctx, { syncKey, ...args }): Promise<StoreFunctions<"internal", Record<never, never>>["get"]["_returnType"]> => {
        await requireSyncKey(syncKey);
        return ctx.runQuery(objects.get, args);
      },
    }),
    chunk: queryGeneric({
      args: { syncKey, object: v.string(), index: v.number() },
      handler: async (ctx, { syncKey, ...args }): Promise<ArrayBuffer | null> => {
        await requireSyncKey(syncKey);
        return ctx.runQuery(objects.chunk, args);
      },
    }),
    list: queryGeneric({
      args: { syncKey, prefix: v.string(), after: v.optional(v.string()) },
      handler: async (ctx, { syncKey, ...args }): Promise<{ keys: string[]; next: string | null }> => {
        await requireSyncKey(syncKey);
        return ctx.runQuery(objects.list, args);
      },
    }),
    latest: queryGeneric({
      args: { syncKey },
      handler: async (ctx, { syncKey }): Promise<string | null> => {
        await requireSyncKey(syncKey);
        return ctx.runQuery(objects.latest, {});
      },
    }),
  };
}

/**
 * A deployment's URL is public, so the key is all that keeps strangers out.
 * Without a proper key set, every call is refused. Digests are compared in
 * constant time, so timing reveals nothing about the key.
 */
async function requireSyncKey(presented: string): Promise<void> {
  const configured = process.env["DEADDROP_SYNC_KEY"]?.trim() ?? "";
  if (configured.length < MIN_KEY_LENGTH || configured.length > MAX_KEY_LENGTH) {
    throw refused(`Set DEADDROP_SYNC_KEY on this deployment to ${MIN_KEY_LENGTH} to ${MAX_KEY_LENGTH} characters before syncing`);
  }
  if (presented.length > MAX_KEY_LENGTH) throw refused("The sync key is not valid for this deployment");
  const [expected, actual] = await Promise.all([digest(configured), digest(presented.trim())]);
  let difference = 0;
  for (let index = 0; index < expected.length; index += 1) difference |= expected[index]! ^ actual[index]!;
  if (difference !== 0) throw refused("The sync key is not valid for this deployment");
}

/** Convex hides the message of any other error from clients in production. */
function refused(message: string): ConvexError<{ code: string; message: string }> {
  return new ConvexError({ code: "DEADDROP_AUTH", message });
}

async function digest(text: string): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
}
