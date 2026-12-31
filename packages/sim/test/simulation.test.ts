import { describe, expect, it } from "vitest";
import { runSeeds, simulate } from "@deaddrop-sync/sim";

/**
 * `DEADDROP_SEED=<n>` replays one seed with its trace; `DEADDROP_SEEDS=<n>` changes the
 * budget (default 10,000). `DEADDROP_FORGET_SEED` and `DEADDROP_FORGET_SEEDS` (default
 * 300) do the same for datasets that forget deletions, whose runs are longer.
 */
const replay = process.env["DEADDROP_SEED"];
const budget = Number(process.env["DEADDROP_SEEDS"] ?? 10_000);
const forgetReplay = process.env["DEADDROP_FORGET_SEED"];
const forgetBudget = Number(process.env["DEADDROP_FORGET_SEEDS"] ?? 300);

describe("deterministic simulation", () => {
  if (forgetReplay !== undefined && replay === undefined) return;
  if (replay !== undefined) {
    it(`replays seed ${replay}`, async () => {
      const result = await simulate({ seed: Number(replay) });
      if (!result.ok) console.log(result.trace.join("\n"));
      expect(result.failure).toBeUndefined();
    });
    return;
  }

  it("is deterministic: one seed always produces the same run", async () => {
    const first = await simulate({ seed: 42 });
    const second = await simulate({ seed: 42 });
    expect(second.trace).toEqual(first.trace);
    expect(second.stats).toEqual(first.stats);
  });

  // In parts, so that none needs longer than the test timeout on a slow machine.
  const part = Math.ceil(budget / 10);
  for (let first = 1; first <= budget; first += part) it(`converges on seeds ${first} to ${Math.min(first + part - 1, budget)} with every fault`, async () => {
    const count = Math.min(part, budget - first + 1);
    const run = await runSeeds(first, count);
    expect(run.ran).toBe(count);
    const report = run.failures.slice(0, 3).map((failure) =>
      `seed ${failure.seed}: ${failure.failure}\n  replay: DEADDROP_SEED=${failure.seed} npx vitest run packages/sim\n  ${failure.trace.slice(-12).join("\n  ")}`);
    expect(report).toEqual([]);
  });

  // The harness must be able to fail: each injected bug is caught within the budget.
  for (const hook of ["ignoreSiteTiebreak", "skipHlcObserve", "markUnreadableApplied", "acceptPlaintext", "compactUncovered", "snapshotClaimsListed", "skipRepair", "pruneUnexplained", "dropParked", "skipConflictPublish", "staleOrphans", "settleHidden"] as const) {
    it(`catches the injected bug ${hook}`, async () => {
      const run = await runSeeds(1, Math.min(budget, 2_000), { hooks: { [hook]: true }, stopOnFailure: true });
      expect(run.failures.length).toBeGreaterThan(0);
    });
  }
});

describe("deterministic simulation of forgetting deletions", () => {
  if (replay !== undefined && forgetReplay === undefined) return;
  if (forgetReplay !== undefined) {
    it(`replays seed ${forgetReplay}`, async () => {
      const result = await simulate({ seed: Number(forgetReplay), forgetting: true });
      if (!result.ok) console.log(result.trace.join("\n"));
      expect(result.failure).toBeUndefined();
    });
    return;
  }

  const part = Math.ceil(forgetBudget / 6);
  for (let first = 1; first <= forgetBudget; first += part) it(`converges on seeds ${first} to ${Math.min(first + part - 1, forgetBudget)}`, async () => {
    const count = Math.min(part, forgetBudget - first + 1);
    const run = await runSeeds(first, count, { forgetting: true });
    expect(run.ran).toBe(count);
    const report = run.failures.slice(0, 3).map((failure) =>
      `seed ${failure.seed}: ${failure.failure}\n  replay: DEADDROP_FORGET_SEED=${failure.seed} npx vitest run packages/sim/test/simulation.test.ts\n  ${failure.trace.slice(-12).join("\n  ")}`);
    expect(report).toEqual([]);
  });

  // The others are too rare here: forgetting.test.ts breaks each rule on purpose.
  for (const hook of ["neverExpire", "forgetEarly", "dropUnsent"] as const) {
    it(`catches the injected bug ${hook}`, async () => {
      const run = await runSeeds(1, Math.min(forgetBudget, 100), { hooks: { [hook]: true }, forgetting: true, stopOnFailure: true });
      expect(run.failures.length).toBeGreaterThan(0);
    });
  }
});
