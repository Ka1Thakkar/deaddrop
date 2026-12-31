import { parentPort, workerData } from "node:worker_threads";
import type { TestHooks } from "@deaddrop-sync/core";
import { simulate } from "./simulate.ts";

interface Job {
  readonly seeds: readonly number[];
  readonly hooks?: TestHooks;
  readonly forgetting: boolean;
  /** Stop at the first failing seed. */
  readonly stopOnFailure: boolean;
}

const job = workerData as Job;
const failures: { seed: number; failure: string; trace: readonly string[] }[] = [];
let ran = 0;
for (const seed of job.seeds) {
  const result = await simulate({ seed, forgetting: job.forgetting, ...(job.hooks ? { hooks: job.hooks } : {}) });
  ran += 1;
  if (!result.ok) {
    failures.push({ seed, failure: result.failure ?? "unknown", trace: result.trace.slice(-40) });
    if (job.stopOnFailure) break;
  }
}
parentPort!.postMessage({ ran, failures });
