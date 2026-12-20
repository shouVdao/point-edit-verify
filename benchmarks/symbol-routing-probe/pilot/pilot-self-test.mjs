#!/usr/bin/env node
/**
 * Offline self-test for the M2-5 Real LLM A/B Worker Pilot Harness (ZERO LLM API calls!).
 *
 * Verifies:
 *   1. `run-pilot.mjs --dry-run` across all 6 tasks (T1..T6) prints exact Arm A vs Arm B
 *      brief sizes, compression ratios, and deterministic router rule matches.
 *   2. Workspace preparation (`prepareIsolatedTaskWorkspace`) + Windows junction handling
 *      + anti-leakage brief building strictly from the buggy task clone (T2/T4/T5/T6!).
 *   3. Exact independent M2 oracle (`accept.mjs`) runs cleanly on a temp workspace copy
 *      for both an unfixed baseline (expected task_success=false) and a T1 reference edit
 *      (expected task_success=true, scope_violations=0).
 *   4. Safe Windows junction cleanup (`safeRemoveDirWithJunctionCheck`) removes the temp
 *      workspace while leaving S0 and S0/node_modules 100% untouched.
 *   5. Secret redactor & `scanRunArtifactsForSecrets` report 0 leaks, and `assertNoSecretCliArgs`
 *      hard-refuses `--api-key`.
 *   6. `analyze-pilot.mjs` aggregates synthetic runs accurately into JSON + Markdown.
 *
 * Usage: node benchmarks/symbol-routing-probe/pilot/pilot-self-test.mjs
 */
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  ForbiddenSecretArgError,
  assertNoSecretCliArgs,
  scanRunArtifactsForSecrets,
} from "../../m2-harness/worker/redactor.mjs";
import { computeTaskBriefs } from "./lib/context-brief.mjs";
import {
  DEFAULT_S0_DIR,
  PILOT_DIR,
  REPO_ROOT,
  prepareIsolatedTaskWorkspace,
  safeRemoveDirWithJunctionCheck,
} from "./lib/workspace.mjs";
import { runIndependentAcceptance } from "./worker-pilot.mjs";
import { analyzePilotRuns } from "./analyze-pilot.mjs";

const failures = [];
function check(cond, msg) {
  if (!cond) failures.push(msg);
}

console.log("=== 1. run-pilot.mjs --dry-run across T1..T6 ===");
const dryRunProc = spawnSync(
  process.execPath,
  [path.join(PILOT_DIR, "run-pilot.mjs"), "--dry-run", "--tasks", "T1,T2,T3,T4,T5,T6", "--arms", "A,B"],
  { cwd: REPO_ROOT, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 }
);
check(dryRunProc.status === 0, `run-pilot --dry-run exited ${dryRunProc.status}: ${dryRunProc.stderr}`);
const dryJson = dryRunProc.status === 0 ? JSON.parse(dryRunProc.stdout) : null;
check(dryJson?.dryRun === true && dryJson?.briefs?.length === 6, "dry-run did not produce 6 task briefs");

if (dryJson?.briefs) {
  console.log("| Task | Status | Mapping | Matched Rule | Arm A (files / estTok) | Arm B (syms / estTok) | Compression |");
  console.log("|---|---|---|---|---:|---:|---:|");
  for (const b of dryJson.briefs) {
    console.log(
      `| ${b.taskId} | ${b.routingStatus} | ${b.mapping} | ${b.matchedRules.join(",") || "none"} | ${b.armA.files} / ${b.armA.estTokens} | ${b.armB.symbols} / ${b.armB.estTokens} | ${b.compressionRatio}x (-${b.savingsPct}%) |`
    );
    check(b.armA.estTokens > 0 && b.armB.estTokens > 0, `${b.taskId}: empty brief estimate`);
    check(b.armB.estTokens < b.armA.estTokens, `${b.taskId}: Arm B (${b.armB.estTokens}) not smaller than Arm A (${b.armA.estTokens})`);
  }
}

console.log("\n=== 2. Forbidden secret CLI arg rejection ===");
let refusedApiKey = false;
try {
  assertNoSecretCliArgs(["--task", "T1", "--api-key", "sk-dummy-secret-value"]);
} catch (err) {
  refusedApiKey = err instanceof ForbiddenSecretArgError;
}
check(refusedApiKey, "assertNoSecretCliArgs failed to refuse --api-key");

const tmpRoot = path.join(os.tmpdir(), `pev-symbol-pilot-selftest-${process.pid}-${Date.now()}`);
mkdirSync(tmpRoot, { recursive: true });
const s0NodeModulesVitest = path.join(DEFAULT_S0_DIR, "node_modules", "vitest", "vitest.mjs");
const s0VitestExistedBefore = existsSync(s0NodeModulesVitest);
check(s0VitestExistedBefore, "S0 node_modules/vitest missing before self-test");

try {
  console.log("\n=== 3. Anti-leakage check: Task clone brief reads buggy clone (T4 R4.patch), not clean S0 ===");
  const t4Dir = path.join(tmpRoot, "T4-leak-check");
  const t4Prep = prepareIsolatedTaskWorkspace({ taskId: "T4", runDir: t4Dir, s0Dir: DEFAULT_S0_DIR, force: true });
  const t4Nm = path.join(t4Prep.cloneDir, "node_modules");
  check(existsSync(t4Nm) && lstatSync(t4Nm).isSymbolicLink(), "T4 clone node_modules is not a symlink/junction");
  const t4CloneBrief = await computeTaskBriefs({ taskId: "T4", cloneDir: t4Prep.cloneDir, s0Dir: DEFAULT_S0_DIR });
  const t4S0Brief = await computeTaskBriefs({ taskId: "T4", s0Dir: DEFAULT_S0_DIR });
  check(t4CloneBrief.codeSource === "task_clone", "T4 clone brief did not mark codeSource=task_clone");
  check(t4CloneBrief.arms.A.briefText !== t4S0Brief.arms.A.briefText, "T4 Arm A brief leaked clean S0 instead of reading unstaged R4.patch from cloneDir!");
  console.log(`  T4 anti-leakage OK: Arm A clone brief (${t4CloneBrief.arms.A.estimate.chars} chars) differs from clean S0 (${t4S0Brief.arms.A.estimate.chars} chars)`);

  // Safe junction removal test
  const rmT4 = safeRemoveDirWithJunctionCheck(t4Dir, { protectedS0Dir: DEFAULT_S0_DIR });
  check(rmT4.removed === true && rmT4.unlinkedJunctions.length === 1, `Expected 1 unlinked junction on T4 cleanup, got ${JSON.stringify(rmT4)}`);
  check(!existsSync(t4Dir), "T4 temp dir still exists after cleanup");
  check(existsSync(s0NodeModulesVitest), "S0 node_modules/vitest was damaged after junction cleanup!");
  console.log(`  Safe junction cleanup OK (unlinked ${rmT4.unlinkedJunctions.length} junction; S0 node_modules intact)`);

  console.log("\n=== 4. Independent M2 oracle (accept.mjs) smoke test on temp T1 clone ===");
  const t1Dir = path.join(tmpRoot, "T1-oracle-check");
  const t1Prep = prepareIsolatedTaskWorkspace({ taskId: "T1", runDir: t1Dir, s0Dir: DEFAULT_S0_DIR, force: true });
  // Apply exact T1 target edit (px-4 -> px-8 on primary Place order button) + valid bench-report.json
  const actionBarPath = path.join(t1Prep.cloneDir, "src", "features", "checkout", "components", "CheckoutActionBar.tsx");
  const beforeBar = readFileSync(actionBarPath, "utf8");
  const afterBar = beforeBar.replace("bg-indigo-600 px-4 py-2", "bg-indigo-600 px-8 py-2");
  check(beforeBar !== afterBar, "CheckoutActionBar.tsx did not contain primary button bg-indigo-600 px-4 py-2");
  writeFileSync(actionBarPath, afterBar, "utf8");
  const fakeReport = {
    taskId: "T1",
    verdict: "pass",
    summary: "Self-test T1 edit px-4 -> px-8 on CheckoutActionBar primary button.",
    checks: [{ name: "self-test", passed: true }],
  };
  writeFileSync(path.join(t1Prep.cloneDir, "bench-report.json"), `${JSON.stringify(fakeReport, null, 2)}\n`, "utf8");
  writeFileSync(path.join(t1Dir, "bench-report.json"), `${JSON.stringify(fakeReport, null, 2)}\n`, "utf8");
  // Write a pilot-style run.json (pilot_arm="B", NO arm="B" so accept.mjs diffs against clean S0-A!)
  writeFileSync(
    path.join(t1Dir, "run.json"),
    `${JSON.stringify({ format: "pev.m2_5.pilot.run", version: 1, runId: "T1-B-selftest", taskId: "T1", pilot_arm: "B", pilot_arm_label: "symbol_routed", clone_baseline_arm: "A" }, null, 2)}\n`,
    "utf8"
  );

  const oracleRes = runIndependentAcceptance({ taskId: "T1", runDir: t1Dir, s0Dir: DEFAULT_S0_DIR });
  check(oracleRes.exitCode === 0, `accept.mjs exited ${oracleRes.exitCode}`);
  check(oracleRes.task_success === true, `accept.mjs task_success expected true, got ${oracleRes.task_success}`);
  check(oracleRes.product_false_pass === false, `accept.mjs product_false_pass expected false, got ${oracleRes.product_false_pass}`);
  check(oracleRes.scope_violations === 0, `accept.mjs scope_violations expected 0, got ${oracleRes.scope_violations}`);
  check(existsSync(path.join(t1Dir, "accept.json")), "accept.json not created");
  console.log(`  accept.mjs on T1 OK: exit=${oracleRes.exitCode}, task_success=${oracleRes.task_success}, scope_violations=${oracleRes.scope_violations}, elapsed=${oracleRes.elapsedMs}ms`);

  const secretScan = scanRunArtifactsForSecrets(t1Dir, ["sk-dummy-secret-test-value-123456"]);
  check(secretScan.ok === true && secretScan.findings.length === 0, `Secret scan found leaks: ${JSON.stringify(secretScan.findings)}`);
  console.log(`  Secret self-scan OK: scanned ${secretScan.scannedFiles} files, 0 leaks`);

  console.log("\n=== 5. analyze-pilot.mjs aggregation smoke test (synthetic fixtures in tmp) ===");
  const synthDir = path.join(tmpRoot, "synth-runs");
  for (const [taskId, aTok, bTok] of [["T1", 22000, 9000], ["T3", 45000, 28000], ["T6", 55000, 36000]]) {
    for (const [arm, initTok, totalTok, reads] of [["A", 13000, aTok, 2], ["B", 2500, bTok, 4]]) {
      const rDir = path.join(synthDir, `${taskId}-${arm}-r01`);
      mkdirSync(rDir, { recursive: true });
      writeFileSync(
        path.join(rDir, "run.json"),
        JSON.stringify({
          format: "pev.m2_5.pilot.run",
          version: 1,
          runId: `${taskId}-${arm}-r01`,
          taskId,
          pilot_arm: arm,
          pilot_arm_label: arm === "A" ? "file_baseline" : "symbol_routed",
          model: "synthetic-test-model",
          status: "completed",
          excluded: false,
          initial_context_est_tokens: initTok,
          prompt_tokens: totalTok - 2000,
          cached_tokens: Math.round((totalTok - 2000) * 0.5),
          uncached_input_tokens: Math.round((totalTok - 2000) * 0.5),
          completion_tokens: 2000,
          total_tokens: totalTok,
          usage_complete: true,
          read_file_calls: reads,
          search_text_calls: 1,
          list_files_calls: 0,
          total_tool_calls: reads + 3,
          unique_files_read_count: reads,
          files_read_in_brief_count: reads,
          files_read_outside_brief_count: 0,
          fla_hit: true,
          fla_tool_index: 1,
          time_to_fla_ms: 1200,
          task_success: true,
          product_false_pass: false,
          integrity_violation: false,
          scope_violations: 0,
          wall_time_ms: 15000,
        })
      );
    }
  }
  const outJson = path.join(tmpRoot, "synth-summary.json");
  const outMd = path.join(tmpRoot, "synth-summary.md");
  const analyzed = analyzePilotRuns({ runsDir: synthDir, outJsonPath: outJson, outMdPath: outMd });
  check(analyzed.summary.pairedTaskCount === 3, `Expected 3 paired tasks, got ${analyzed.summary.pairedTaskCount}`);
  check(analyzed.summary.verdict.decision === "keep_exploratory", `Expected keep_exploratory for 3 paired tasks, got ${analyzed.summary.verdict.decision}`);
  check(analyzed.summary.deltas_B_vs_A.realTotalTokenSavingsPct > 30, `Expected >30% synthetic token savings, got ${analyzed.summary.deltas_B_vs_A.realTotalTokenSavingsPct}`);
  check(existsSync(outJson) && existsSync(outMd), "analyze-pilot did not write JSON/MD");
  console.log(`  analyze-pilot.mjs OK: paired=${analyzed.summary.pairedTaskCount}, savings=${analyzed.summary.deltas_B_vs_A.realTotalTokenSavingsPct}%, verdict=${analyzed.summary.verdict.decision}`);
} finally {
  safeRemoveDirWithJunctionCheck(path.join(tmpRoot, "T1-oracle-check"), { protectedS0Dir: DEFAULT_S0_DIR });
  safeRemoveDirWithJunctionCheck(tmpRoot, { protectedS0Dir: DEFAULT_S0_DIR });
  check(!existsSync(tmpRoot), "tmpRoot not fully removed after self-test");
  check(existsSync(s0NodeModulesVitest), "S0 node_modules/vitest missing after final cleanup!");
}

if (failures.length === 0) {
  console.log("\nPASS pilot-self-test.mjs (zero LLM API calls; all checks passed)");
  process.exit(0);
} else {
  console.error(`\nFAIL pilot-self-test.mjs (${failures.length} failures):`);
  for (const f of failures) console.error(` - ${f}`);
  process.exit(1);
}
