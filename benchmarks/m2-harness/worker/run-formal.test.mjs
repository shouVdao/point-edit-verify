/**
 * Unit tests for `run-formal.mjs` (balanced 50/50 order, <=1 infra retry,
 * resumability, canonical exclusion logging, and prompt builder parity).
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { buildBalancedFormalRunOrder, runFormalExperiment } from "./run-formal.mjs";
import { assertPromptPurity, buildWorkerSystemPrompt } from "./worker.mjs";
import { PROMPTS } from "../lib/prompts.mjs";

describe("run-formal: balanced block randomization & governance", () => {
  it("produces exact 50/50 A/B ordering balance for every (tier, task) when replicates=6", () => {
    const order = buildBalancedFormalRunOrder({
      tiers: ["lightweight", "strong"],
      tasks: ["T1", "T2", "T3", "T4", "T5", "T6"],
      arms: ["A", "B"],
      replicates: 6,
      seed: "pev-m2-formal-test-seed",
    });

    assert.equal(order.plannedRuns, 144);
    assert.equal(order.balancedPerTaskWhenEven, true);
    const ids = new Set(order.runs.map((r) => r.runId));
    assert.equal(ids.size, 144, "all 144 runIds must be globally unique");

    for (const tier of ["lightweight", "strong"]) {
      for (const taskId of ["T1", "T2", "T3", "T4", "T5", "T6"]) {
        let aFirst = 0;
        let bFirst = 0;
        for (let rep = 1; rep <= 6; rep += 1) {
          const pair = order.runs.filter(
            (r) => r.tier === tier && r.taskId === taskId && r.replicate === rep
          );
          assert.equal(pair.length, 2);
          if (pair[0].arm === "A") aFirst += 1;
          else bFirst += 1;
        }
        assert.equal(aFirst, 3, `${tier}/${taskId} must have exactly 3 A-first blocks`);
        assert.equal(bFirst, 3, `${tier}/${taskId} must have exactly 3 B-first blocks`);
      }
    }
  });

  it("retries pre-first-token infra failure at most once, archives attempt1, stamps retryOf, and supports --resume", async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "pev-run-formal-test-"));
    try {
      const attemptsByRun = new Map();
      const mockExecutor = async (opts) => {
        const count = (attemptsByRun.get(opts.runId) ?? 0) + 1;
        attemptsByRun.set(opts.runId, count);
        mkdirSync(opts.runDir, { recursive: true });

        // First attempt on lightweight-T2-A-r01 fails pre-first-token infra; retry succeeds.
        if (opts.runId === "lightweight-T2-A-r01" && count === 1) {
          const runDoc = {
            runId: opts.runId,
            tier: opts.tier,
            taskId: opts.taskId,
            arm: opts.arm,
            replicate: opts.replicate,
            status: "invalid_infra",
            excluded: true,
            exclusionReason: "infra_failure_before_first_token",
            exclusionDetail: "simulated transient 503",
          };
          writeFileSync(path.join(opts.runDir, "run.json"), JSON.stringify(runDoc, null, 2));
          return { ok: false, invalidInfra: true, run: runDoc, acceptance: null };
        }

        // Persistent infra failure on strong-T2-B-r01 stays excluded after <=1 retry (2 total attempts)
        if (opts.runId === "strong-T2-B-r01") {
          const runDoc = {
            runId: opts.runId,
            tier: opts.tier,
            taskId: opts.taskId,
            arm: opts.arm,
            replicate: opts.replicate,
            status: "invalid_infra",
            excluded: true,
            exclusionReason: "infra_failure_before_first_token",
            exclusionDetail: `persistent failure attempt ${count}`,
          };
          writeFileSync(path.join(opts.runDir, "run.json"), JSON.stringify(runDoc, null, 2));
          return { ok: false, invalidInfra: true, run: runDoc, acceptance: null };
        }

        const runDoc = {
          runId: opts.runId,
          tier: opts.tier,
          taskId: opts.taskId,
          arm: opts.arm,
          replicate: opts.replicate,
          status: "completed",
          excluded: false,
          wall_time_ms: 1000,
        };
        const accDoc = { taskSuccess: true, falsePass: false, integrityViolation: false };
        writeFileSync(path.join(opts.runDir, "run.json"), JSON.stringify(runDoc, null, 2));
        writeFileSync(path.join(opts.runDir, "acceptance.json"), JSON.stringify(accDoc, null, 2));
        return { ok: true, invalidInfra: false, run: runDoc, acceptance: accDoc };
      };

      const res1 = await runFormalExperiment({
        runsRoot: tmp,
        tiers: ["lightweight", "strong"],
        tasks: ["T2"],
        arms: ["A", "B"],
        replicates: 1,
        stage: "formal",
        infraRetryDelayMs: 0,
        skipAnalysis: true,
        tierConfigs: {
          lightweight: { model: "mock-weak", apiKeyEnv: "UNUSED" },
          strong: { model: "mock-strong", apiKeyEnv: "UNUSED" },
        },
        runSingleExecutor: mockExecutor,
      });

      assert.equal(res1.plannedRuns, 4);
      assert.equal(attemptsByRun.get("lightweight-T2-A-r01"), 2);
      assert.equal(attemptsByRun.get("strong-T2-B-r01"), 2, "must cap infra retry at <=1");
      assert.equal(res1.excludedRuns, 1);

      const retriedRun = JSON.parse(
        readFileSync(path.join(tmp, "lightweight", "lightweight-T2-A-r01", "run.json"), "utf8")
      );
      assert.equal(retriedRun.retryOf, "lightweight-T2-A-r01-attempt1");
      assert.ok(existsSync(path.join(tmp, "infra-retries", "lightweight-T2-A-r01-attempt1", "run.json")));

      // Verify --resume skips all 4 finished slots (0 new executor invocations)
      const beforeResume = new Map(attemptsByRun);
      const res2 = await runFormalExperiment({
        runsRoot: tmp,
        tiers: ["lightweight", "strong"],
        tasks: ["T2"],
        arms: ["A", "B"],
        replicates: 1,
        stage: "formal",
        resume: true,
        skipAnalysis: true,
        tierConfigs: {
          lightweight: { model: "mock-weak", apiKeyEnv: "UNUSED" },
          strong: { model: "mock-strong", apiKeyEnv: "UNUSED" },
        },
        runSingleExecutor: mockExecutor,
      });
      assert.equal(res2.results.every((r) => r.skipped === true), true);
      assert.deepEqual([...attemptsByRun.entries()], [...beforeResume.entries()]);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("buildWorkerSystemPrompt supplies taskId & regression path neutrally and passes purity guard for T1-T6", () => {
    for (const taskId of ["T1", "T2", "T3", "T4", "T5", "T6"]) {
      const sys = buildWorkerSystemPrompt(taskId);
      assert.ok(sys.includes(taskId));
      assertPromptPurity(sys, PROMPTS[taskId]);
      if (taskId === "T4") {
        assert.ok(sys.includes("read-only review task"));
      } else {
        assert.ok(sys.includes(`test/regression/${taskId}-`));
      }
    }
  });
});
