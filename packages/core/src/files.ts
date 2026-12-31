/** The files of a dataset in storage: their keys, and walking many of them. */

import { parseSegmentName, type FileKind } from "./segment.ts";

export interface ParsedKey {
  readonly key: string;
  readonly site: string;
  readonly name: string;
  readonly seq: number;
  readonly kind: FileKind;
  /** Snapshots of a dataset that forgets deletions. */
  readonly floor?: number;
}

/** `sites/<site>/<kind>/<name>.<kind>` for seg, ckpt or snap; anything else is ignored. */
export function parseKey(sitesPrefix: string, key: string): ParsedKey | undefined {
  if (!key.startsWith(sitesPrefix)) return undefined;
  const parts = key.slice(sitesPrefix.length).split("/");
  if (parts.length !== 3 || !/^[0-9a-f]{32}$/.test(parts[0]!)) return undefined;
  const parsed = parseSegmentName(parts[2]!);
  if (!parsed || parts[1] !== parsed.kind) return undefined;
  return { key, site: parts[0]!, name: parts[2]!, seq: parsed.seq, kind: parsed.kind, ...(parsed.floor === undefined ? {} : { floor: parsed.floor }) };
}

/** Run `fn` on every item with at most `limit` running at once; rethrow the first failure after all settle. */
export async function forEachLimit<T>(items: readonly T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) await fn(items[next++]!);
  });
  const results = await Promise.allSettled(workers);
  const failure = results.find((result) => result.status === "rejected");
  if (failure) throw failure.reason;
}
