import {
  anyApi,
  internalMutationGeneric,
  mutationGeneric,
  queryGeneric,
  type DataModelFromSchemaDefinition,
  type GenericMutationCtx,
  type MutationBuilder,
  type QueryBuilder,
} from "convex/server";
import { ConvexError, v, type GenericId } from "convex/values";
import type schema from "./schema.ts";

type DataModel = DataModelFromSchemaDefinition<typeof schema>;
type MutationCtx = GenericMutationCtx<DataModel>;
type ObjectId = GenericId<"objects">;
const query = queryGeneric as QueryBuilder<DataModel, "public">;
const mutation = mutationGeneric as MutationBuilder<DataModel, "public">;
const internalMutation = internalMutationGeneric as MutationBuilder<DataModel, "internal">;

const LIST_PAGE = 1_000;
/** Chunks deleted per transaction, well inside Convex's 16 MiB limit. */
const PURGE_BATCH = 4;
/** An upload not finished by then was abandoned. */
const UPLOAD_EXPIRY_MS = 24 * 60 * 60 * 1_000;

/** Store a file that fits in one chunk. */
export const put = mutation({
  args: { key: v.string(), bytes: v.bytes() },
  returns: v.null(),
  handler: async (ctx, { key, bytes }) => {
    await removeKey(ctx, key);
    const object = await ctx.db.insert("objects", { key, committed: Date.now(), size: bytes.byteLength, chunks: 1 });
    await ctx.db.insert("chunks", { object, index: 0, bytes });
    return null;
  },
});

/** Start uploading a larger file: `begin`, `append` each chunk in order, then `commit`. */
export const begin = mutation({
  args: {},
  returns: v.string(),
  handler: async (ctx) => {
    const object = await ctx.db.insert("objects", { size: 0, chunks: 0 });
    await ctx.scheduler.runAfter(UPLOAD_EXPIRY_MS, anyApi["objects"]!["expire"]!, { object });
    return object;
  },
});

export const append = mutation({
  args: { object: v.id("objects"), index: v.number(), bytes: v.bytes() },
  returns: v.null(),
  handler: async (ctx, { object, index, bytes }) => {
    const upload = await openUpload(ctx, object);
    if (upload.chunks !== index) throw new ConvexError({ code: "DEADDROP_STORAGE", message: `Expected chunk ${upload.chunks}, got ${index}` });
    await ctx.db.insert("chunks", { object, index, bytes });
    await ctx.db.patch(object, { chunks: index + 1, size: upload.size + bytes.byteLength });
    return null;
  },
});

/** Make a finished upload visible under its key, replacing what was there, in one transaction. */
export const commit = mutation({
  args: { object: v.id("objects"), key: v.string(), size: v.number() },
  returns: v.null(),
  handler: async (ctx, { object, key, size }) => {
    const upload = await openUpload(ctx, object);
    if (upload.size !== size) throw new ConvexError({ code: "DEADDROP_STORAGE", message: `Expected ${size} bytes, received ${upload.size}` });
    await removeKey(ctx, key);
    await ctx.db.patch(object, { key, committed: Date.now() });
    return null;
  },
});

/** A file's first chunk, and what is needed to read the others. */
export const get = query({
  args: { key: v.string() },
  returns: v.union(v.null(), v.object({ object: v.string(), size: v.number(), chunks: v.number(), first: v.bytes() })),
  handler: async (ctx, { key }) => {
    const found = await ctx.db.query("objects").withIndex("by_key", (q) => q.eq("key", key)).unique();
    if (!found) return null;
    const first = await ctx.db.query("chunks").withIndex("by_object", (q) => q.eq("object", found._id).eq("index", 0)).unique();
    if (!first) throw new ConvexError({ code: "DEADDROP_STORAGE", message: "A stored file has lost its first chunk" });
    return { object: found._id, size: found.size, chunks: found.chunks, first: first.bytes };
  },
});

/** One further chunk, or null when the file was replaced or deleted meanwhile. */
export const chunk = query({
  args: { object: v.id("objects"), index: v.number() },
  returns: v.union(v.null(), v.bytes()),
  handler: async (ctx, { object, index }) => {
    const found = await ctx.db.query("chunks").withIndex("by_object", (q) => q.eq("object", object).eq("index", index)).unique();
    return found?.bytes ?? null;
  },
});

/** Keys under a prefix, a page at a time. `next` is the `after` of the next page. */
export const list = query({
  args: { prefix: v.string(), after: v.optional(v.string()) },
  returns: v.object({ keys: v.array(v.string()), next: v.union(v.null(), v.string()) }),
  handler: async (ctx, { prefix, after }) => {
    const page = await ctx.db.query("objects")
      .withIndex("by_key", (q) => (after === undefined ? q.gte("key", prefix) : q.gt("key", after)))
      .take(LIST_PAGE);
    const keys = page.map((found) => found.key!).filter((key) => key.startsWith(prefix));
    // Keys sharing a prefix are next to each other, so a page that is not full of them is the last.
    return { keys, next: keys.length === LIST_PAGE ? keys.at(-1)! : null };
  },
});

export const remove = mutation({
  args: { key: v.string() },
  returns: v.null(),
  handler: async (ctx, { key }) => {
    await removeKey(ctx, key);
    return null;
  },
});

/** The newest file. A client that subscribes to this hears about every write. */
export const latest = query({
  args: {},
  returns: v.union(v.null(), v.string()),
  handler: async (ctx) => (await ctx.db.query("objects").withIndex("by_committed", (q) => q.gt("committed", 0)).order("desc").first())?._id ?? null,
});

/** Drop an upload that was never committed. */
export const expire = internalMutation({
  args: { object: v.id("objects") },
  returns: v.null(),
  handler: async (ctx, { object }) => {
    const upload = await ctx.db.get(object);
    if (!upload || upload.key !== undefined) return null;
    await ctx.db.delete(object);
    await purgeChunks(ctx, object);
    return null;
  },
});

export const purge = internalMutation({
  args: { object: v.id("objects") },
  returns: v.null(),
  handler: async (ctx, { object }) => {
    await purgeChunks(ctx, object);
    return null;
  },
});

async function openUpload(ctx: MutationCtx, object: ObjectId) {
  const upload = await ctx.db.get(object);
  if (!upload || upload.key !== undefined) throw new ConvexError({ code: "DEADDROP_STORAGE", message: "The upload expired or was already committed" });
  return upload;
}

async function removeKey(ctx: MutationCtx, key: string): Promise<void> {
  const found = await ctx.db.query("objects").withIndex("by_key", (q) => q.eq("key", key)).unique();
  if (!found) return;
  await ctx.db.delete(found._id);
  await purgeChunks(ctx, found._id);
}

/** Delete a batch of an object's chunks now, and the rest in transactions of their own. */
async function purgeChunks(ctx: MutationCtx, object: ObjectId): Promise<void> {
  const batch = await ctx.db.query("chunks").withIndex("by_object", (q) => q.eq("object", object)).take(PURGE_BATCH);
  for (const found of batch) await ctx.db.delete(found._id);
  if (batch.length === PURGE_BATCH) await ctx.scheduler.runAfter(0, anyApi["objects"]!["purge"]!, { object });
}
