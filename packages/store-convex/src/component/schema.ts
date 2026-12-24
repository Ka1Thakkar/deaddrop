import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";

export default defineSchema({
  /** One stored file. It has no key while its chunks are still being uploaded. */
  objects: defineTable({
    key: v.optional(v.string()),
    /** When it got its key, in milliseconds since the Unix epoch. */
    committed: v.optional(v.number()),
    size: v.number(),
    chunks: v.number(),
  }).index("by_key", ["key"]).index("by_committed", ["committed"]),
  /** A Convex document holds at most 1 MiB, so a file's bytes are split over several. */
  chunks: defineTable({
    object: v.id("objects"),
    index: v.number(),
    bytes: v.bytes(),
  }).index("by_object", ["object", "index"]),
});
