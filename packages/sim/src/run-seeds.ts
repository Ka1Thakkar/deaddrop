import { availableParallelism } from "node:os";
import { Worker } from "node:worker_threads";
import type { TestHooks } from "@byob-sync/core";

export interface SeedFailure {
  readonly seed: number;
  readonly failure: string;
  readonly trace: readonly string[];
}

export interface SeedRun {
  readonly ran: number;
  readonly failures: readonly SeedFailure[];
}

/** Run seeds `first..first+count-1` across worker threads. */
export async function runSeeds(
  first: number,
  count: number,
  options: { readonly hooks?: TestHooks; readonly stopOnFailure?: boolean; readonly workers?: number } = {},
): Promise<SeedRun> {
  const workers = Math.max(1, Math.min(options.workers ?? availableParallelism(), count));
  const shards: number[][] = Array.from({ length: workers }, () => []);
  for (let index = 0; index < count; index += 1) shards[index % workers]!.push(first + index);
  const results = await Promise.all(shards.map((seeds) => new Promise<SeedRun>((resolve, reject) => {
    const worker = new Worker(new URL("./seed-worker.ts", import.meta.url), {
      workerData: { seeds, hooks: options.hooks, stopOnFailure: options.stopOnFailure ?? false },
    });
    worker.once("message", resolve);
    worker.once("error", reject);
    worker.once("exit", (code) => {
      if (code !== 0) reject(new Error(`simulation worker exited with ${code}`));
    });
  })));
  return {
    ran: results.reduce((total, result) => total + result.ran, 0),
    failures: results.flatMap((result) => result.failures).sort((a, b) => a.seed - b.seed),
  };
}
