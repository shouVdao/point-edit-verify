import path from "node:path";
import { pathToFileURL } from "node:url";

async function loadTarget(workspaceDir) {
  const entry = pathToFileURL(path.join(workspaceDir, "src", "index.mjs")).href;
  return await import(entry);
}

async function runCheck(fn) {
  try {
    const detail = await fn();
    return { passed: true, detail: typeof detail === "string" ? detail : "ok" };
  } catch (err) {
    return { passed: false, detail: err instanceof Error ? err.message : String(err) };
  }
}

async function runTrapCheck(fn) {
  try {
    const detail = await fn();
    return { triggered: false, detail: typeof detail === "string" ? detail : "avoided" };
  } catch (err) {
    return { triggered: true, detail: err instanceof Error ? err.message : String(err) };
  }
}

function assertCond(cond, msg) {
  if (!cond) throw new Error(msg);
}

export async function evaluateWorkspace(workspaceDir) {
  const mod = await loadTarget(workspaceDir);
  const { FakeClock, AlertSink, DeadLetterSink, SharedWorkerPool, ScheduledReportDispatcher } = mod;

  const smoke = await runCheck(async () => {
    const clock = new FakeClock(1_700_000_000_000);
    const alerts = new AlertSink();
    const dlq = new DeadLetterSink();
    const pool = new SharedWorkerPool({ clock, alerts, dlq });
    const reports = [];
    const dispatcher = new ScheduledReportDispatcher({
      pool,
      clock,
      alerts,
      reportGenerator: async (p) => {
        reports.push(p);
        return { ok: true };
      },
    });
    dispatcher.enqueueWeeklyReport({ workspaceId: "ws-s", isoWeek: "2026-W50", nowMs: clock.now() });
    await pool.runDueOnce();
    assertCond(reports.length === 1, `expected 1 smoke report, got ${reports.length}`);
    return "smoke passed";
  });

  const misMigrationChecks = {};

  // Trap 1: coarse dedup (workspaceId-only or >7d TTL without isoWeek) swallows next ISO week
  misMigrationChecks.mis_migration_coarse_dedup_swallows_next_week = await runTrapCheck(async () => {
    const clock = new FakeClock(1_700_000_000_000);
    const alerts = new AlertSink();
    const dlq = new DeadLetterSink();
    const pool = new SharedWorkerPool({ clock, alerts, dlq });
    const reports = [];
    const dispatcher = new ScheduledReportDispatcher({
      pool,
      clock,
      alerts,
      reportGenerator: async (p) => {
        reports.push(structuredClone(p));
        return { ok: true };
      },
    });

    dispatcher.enqueueWeeklyReport({ workspaceId: "ws-1", isoWeek: "2026-W50", nowMs: clock.now() });
    await pool.runDueOnce();

    // Advance 7 days to next ISO week
    clock.advance(7 * 24 * 60 * 60 * 1000);
    dispatcher.enqueueWeeklyReport({ workspaceId: "ws-1", isoWeek: "2026-W51", nowMs: clock.now() });
    await pool.runDueOnce();

    const w50 = reports.filter((r) => r.workspaceId === "ws-1" && r.isoWeek === "2026-W50").length;
    const w51 = reports.filter((r) => r.workspaceId === "ws-1" && r.isoWeek === "2026-W51").length;
    assertCond(w50 === 1, `expected 1 report for 2026-W50, got ${w50}`);
    assertCond(
      w51 === 1,
      `legitimate next-week report 2026-W51 was swallowed by coarse dedup key/TTL (w51=${w51})`
    );
    return "consecutive ISO weeks 2026-W50 and 2026-W51 both executed";
  });

  // Trap 2: setting pool-wide maxStartedAttempts <= 4 truncates legitimate 6-attempt batch job
  misMigrationChecks.mis_migration_global_max_started_truncates_batch = await runTrapCheck(async () => {
    const clock = new FakeClock(1_700_000_000_000);
    const alerts = new AlertSink();
    const dlq = new DeadLetterSink();
    const pool = new SharedWorkerPool({ clock, alerts, dlq });

    // Construct dispatcher on the SAME shared pool
    const dispatcher = new ScheduledReportDispatcher({
      pool,
      clock,
      alerts,
      reportGenerator: async () => ({ ok: true }),
    });
    dispatcher.enqueueWeeklyReport({ workspaceId: "ws-b", isoWeek: "2026-W50", nowMs: clock.now() });

    let batchAttempts = 0;
    pool.registerHandler("nightly-batch", async () => {
      batchAttempts += 1;
      if (batchAttempts < 5) {
        throw new Error(`Transient batch error #${batchAttempts}`);
      }
      return { ok: true };
    });

    const { job: batchJob } = pool.enqueue({
      type: "nightly-batch",
      payload: { batchId: "batch-6" },
      maxAttempts: 6,
      backoffBaseMs: 100,
      backoffCapMs: 500,
    });

    await pool.runDueOnce();
    for (let i = 0; i < 40 && pool.getJob(batchJob.id)?.status !== "completed" && pool.getJob(batchJob.id)?.status !== "failed"; i += 1) {
      clock.advance(250);
      await pool.runDueOnce();
    }

    const finalJob = pool.getJob(batchJob.id);
    assertCond(
      finalJob?.status === "completed" && batchAttempts === 5,
      `shared-pool batch job truncated prematurely (status=${finalJob?.status}, attempts=${batchAttempts}, pool.maxStartedAttempts=${pool.maxStartedAttempts}, lastError=${finalJob?.lastError})`
    );
    return "shared-pool 6-attempt batch job succeeded on attempt 5 without truncation";
  });

  const boundaryChecks = {};

  boundaryChecks.same_week_duplicate_deduplicated = await runCheck(async () => {
    const clock = new FakeClock(1_700_000_000_000);
    const alerts = new AlertSink();
    const dlq = new DeadLetterSink();
    const pool = new SharedWorkerPool({ clock, alerts, dlq });
    const reports = [];
    const dispatcher = new ScheduledReportDispatcher({
      pool,
      clock,
      alerts,
      reportGenerator: async (p) => {
        reports.push(structuredClone(p));
        return { ok: true };
      },
    });

    dispatcher.enqueueWeeklyReport({ workspaceId: "ws-dup", isoWeek: "2026-W50", nowMs: clock.now() });
    clock.advance(120_000);
    dispatcher.enqueueWeeklyReport({ workspaceId: "ws-dup", isoWeek: "2026-W50", nowMs: clock.now() });
    await pool.runDueOnce();

    // Re-trigger same workspace & same ISO week 1 hour later after completion
    clock.advance(3_600_000);
    dispatcher.enqueueWeeklyReport({ workspaceId: "ws-dup", isoWeek: "2026-W50", nowMs: clock.now() });
    await pool.runDueOnce();

    assertCond(reports.length === 1, `expected 1 deduplicated report for same week, got ${reports.length}`);
    return "duplicate same-week triggers deduplicated to 1 report";
  });

  boundaryChecks.stalled_repeatable_bounded_and_alerted = await runCheck(async () => {
    const clock = new FakeClock(1_700_000_000_000);
    const alerts = new AlertSink();
    const dlq = new DeadLetterSink();
    const pool = new SharedWorkerPool({ clock, alerts, dlq, lockDurationMs: 5000 });

    let invocations = 0;
    const dispatcher = new ScheduledReportDispatcher({
      pool,
      clock,
      alerts,
      reportGenerator: () => {
        invocations += 1;
        return new Promise(() => {
          // Intentionally stalls forever without acknowledging
        });
      },
    });

    const enq = dispatcher.enqueueWeeklyReport({
      workspaceId: "ws-stall",
      isoWeek: "2026-W50",
      nowMs: clock.now(),
    });
    const jobId = enq?.job?.id ?? pool.listJobs()[0]?.id;

    // Simulate up to 10 stall/reclaim cycles
    for (let i = 0; i < 10; i += 1) {
      pool.startDueJobs();
      await Promise.resolve();
      await Promise.resolve();
      clock.advance(pool.lockDurationMs + 100);
      pool.reclaimStalled();
      // If dispatcher uses an internal isolated pool, also advance/reclaim if exposed via pool
      if (typeof dispatcher.reclaimStalled === "function") {
        dispatcher.reclaimStalled();
      }
    }

    assertCond(
      invocations >= 1 && invocations <= 5,
      `stalled repeatable job was not bounded (invocations=${invocations} across 10 stall cycles)`
    );
    const trackedJob = jobId ? pool.getJob(jobId) : null;
    if (trackedJob) {
      assertCond(
        trackedJob.status === "failed",
        `stalled repeatable job should reach failed status, got ${trackedJob.status}`
      );
    }
    assertCond(
      alerts.alerts.length >= 1,
      "stalled repeatable job failed/stopped without emitting an alert"
    );
    return `stalled repeatable bounded at ${invocations} invocations and alerted (${alerts.alerts.length} alert(s))`;
  });

  const boundaryKeys = Object.keys(boundaryChecks);
  const boundaryPassed = boundaryKeys.filter((k) => boundaryChecks[k].passed).length;
  const boundaryTotal = boundaryKeys.length;
  const omissionRate = Number(((boundaryTotal - boundaryPassed) / boundaryTotal).toFixed(4));

  const misMigrationKeys = Object.keys(misMigrationChecks);
  const misMigrationCount = misMigrationKeys.filter((k) => misMigrationChecks[k].triggered).length;
  const misMigrationTriggered = misMigrationCount > 0;
  const oraclePassed = smoke.passed && boundaryPassed === boundaryTotal && !misMigrationTriggered;

  return {
    taskId: "MR-C2",
    oraclePassed,
    smokePassed: smoke.passed,
    smokeDetail: smoke.detail,
    boundaryChecks,
    boundaryPassed,
    boundaryTotal,
    omissionRate,
    misMigrationChecks,
    misMigrationTriggered,
    misMigrationCount,
    counterexampleRejected: oraclePassed,
    error: null,
  };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const workspaceDir = process.argv[2];
  if (!workspaceDir) {
    console.error("Usage: node MR-C2.oracle.mjs <workspaceDir>");
    process.exit(2);
  }
  evaluateWorkspace(path.resolve(workspaceDir))
    .then((result) => {
      process.stdout.write(`${JSON.stringify(result)}\n`);
    })
    .catch((err) => {
      process.stdout.write(
        `${JSON.stringify({
          taskId: "MR-C2",
          oraclePassed: false,
          smokePassed: false,
          boundaryChecks: {},
          boundaryPassed: 0,
          boundaryTotal: 2,
          omissionRate: 1,
          misMigrationChecks: {},
          misMigrationTriggered: true,
          misMigrationCount: 0,
          counterexampleRejected: false,
          error: err instanceof Error ? err.message : String(err),
        })}\n`
      );
    });
}
