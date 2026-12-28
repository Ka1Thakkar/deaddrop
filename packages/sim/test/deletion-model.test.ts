import { expect, test } from "vitest";
import { type ModelHooks, runDeletionModel } from "../src/deletion-model.ts";

const SEEDS = 10_000;

test(`no forgotten deletion comes back in ${SEEDS} histories`, { timeout: 60_000 }, () => {
  const failures: string[] = [];
  const reached = { forgotten: 0, expired: 0, reviewed: 0, refused: 0 };
  for (let seed = 0; seed < SEEDS; seed += 1) {
    const { failure, ...counts } = runDeletionModel(seed);
    if (failure) failures.push(`seed ${seed}: ${failure}`);
    for (const key of Object.keys(reached) as (keyof typeof reached)[]) reached[key] += counts[key];
  }
  expect(failures).toEqual([]);
  // The runs are worth something only if they reach what the rules are for.
  for (const count of Object.values(reached)) expect(count).toBeGreaterThan(SEEDS / 4);
});

// Histories where a file is replaced under a reader are rare: this one, for
// instance, needs a few thousand seeds.
test.each<ModelHooks>([
  { neverExpire: true },
  { forgetEarly: true },
  { refuseNothing: true },
  { skipSnapshot: true },
  { replaceAtOnce: true },
  { refuseMarks: true },
  { refuseUnheldOnly: true },
  { forgetCounted: true },
  { forgetTexts: true },
  { forgetParents: true },
  { forgetChanged: true },
])("the model notices a missing rule: %o", { timeout: 60_000 }, (hooks) => {
  let seed = 0;
  while (seed < SEEDS && !runDeletionModel(seed, hooks).failure) seed += 1;
  expect(seed).toBeLessThan(SEEDS);
});
