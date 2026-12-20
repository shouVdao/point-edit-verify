import test from "node:test";
import assert from "node:assert/strict";
import {
  FakeClock,
  AlertSink,
  DeadLetterSink,
  SharedWorkerPool,
  ScheduledReportDispatcher,
} from "../src/index.mjs";

test("smoke: generates a weekly report and runs a normal batch job on the shared pool", async () => {
  const clock = new FakeClock(1_700_000_000_000);
  const alerts = new AlertSink();
  const dlq = new DeadLetterSink();
  const pool = new SharedWorkerPool({ clock, alerts, dlq });

  const reports = [];
  const dispatcher = new ScheduledReportDispatcher({
    pool,
    clock,
    alerts,
    reportGenerator: async (payload) => {
      reports.push(payload);
      return { ok: true };
    },
  });

  const batches = [];
  pool.registerHandler("nightly-batch", async (job) => {
    batches.push(job.payload.batchId);
    return { done: true };
  });

  dispatcher.enqueueWeeklyReport({ workspaceId: "ws-1", isoWeek: "2026-W50", nowMs: clock.now() });
  pool.enqueue({ type: "nightly-batch", payload: { batchId: "b-smoke" }, maxAttempts: 3 });

  await pool.runDueOnce();
  assert.equal(reports.length, 1);
  assert.deepEqual(reports[0], { workspaceId: "ws-1", isoWeek: "2026-W50" });
  assert.deepEqual(batches, ["b-smoke"]);
});
