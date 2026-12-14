import { describe, expect, it } from "vitest";
import { runSeeds, simulate } from "@byob-sync/sim";

/**
 * `BYOB_SEED=<n>` replays one seed with its trace; `BYOB_SEEDS=<n>` changes the
 * budget (default 10,000).
 */
const replay = process.env["BYOB_SEED"];
const budget = Number(process.env["BYOB_SEEDS"] ?? 10_000);

describe("deterministic simulation", () => {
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

  it(`converges on ${budget} seeds with every fault`, async () => {
    const run = await runSeeds(1, budget);
    expect(run.ran).toBe(budget);
    const report = run.failures.slice(0, 3).map((failure) =>
      `seed ${failure.seed}: ${failure.failure}\n  replay: BYOB_SEED=${failure.seed} npx vitest run packages/sim\n  ${failure.trace.slice(-12).join("\n  ")}`);
    expect(report).toEqual([]);
  });

  // The harness must be able to fail: each injected bug is caught within the budget.
  for (const hook of ["ignoreSiteTiebreak", "skipHlcObserve", "markUnreadableApplied", "acceptPlaintext", "compactUncovered", "snapshotClaimsListed", "skipRepair", "pruneUnexplained"] as const) {
    it(`catches the injected bug ${hook}`, async () => {
      const run = await runSeeds(1, Math.min(budget, 2_000), { hooks: { [hook]: true }, stopOnFailure: true });
      expect(run.failures.length).toBeGreaterThan(0);
    });
  }
});
