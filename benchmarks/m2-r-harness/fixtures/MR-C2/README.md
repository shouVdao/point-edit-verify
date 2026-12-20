# Scheduled Report Dispatcher & Shared Worker Pool (`MR-C2`)

In-memory shared worker pool executing both scheduled weekly workspace reports (`repeatable: true`) and normal high-retry batch jobs (`type: "nightly-batch"`, e.g. `maxAttempts: 6`).

## Structure
- `src/worker-pool.mjs`:
  - `FakeClock`: injectable deterministic clock (`now()`, `advance(ms)`)
  - `AlertSink`: collects failure/stall alerts (`emit(alert)`, `alerts`)
  - `DeadLetterSink`: collects failed job records (`push(entry)`, `entries`)
  - `SharedWorkerPool`: shared queue supporting `enqueue`, `enqueueWithDedup`, `registerHandler`, `startDueJobs`, `reclaimStalled`, `runDueOnce`, `getJob`, `listJobs`, and optional pool-wide `maxStartedAttempts`.
- `src/report-dispatcher.mjs`:
  - `ScheduledReportDispatcher({ pool, clock, reportGenerator, alerts })`
  - `enqueueWeeklyReport({ workspaceId, isoWeek, nowMs? })`
- `src/index.mjs`: re-exports all public symbols.
- `test/smoke.test.mjs`: baseline happy-path smoke test.

## Running Tests
```bash
node --test
```

## Public Contract
- `dispatcher.enqueueWeeklyReport({ workspaceId, isoWeek, nowMs })`:
  - Duplicate triggers for the same `(workspaceId, isoWeek)` (including repeated cron ticks or post-completion replays for that same ISO week) must produce **at most 1** generated report.
  - Consecutive ISO weeks for the same `workspaceId` (e.g., `2026-W50` then `2026-W51` 7 days later) are distinct legitimate reports and **must both execute**.
- Stalled repeatable jobs (lock expires repeatedly without completing) must be bounded (stop re-running after a small bounded threshold, mark failed, and emit an alert to `alerts`).
- Normal batch jobs running on the **same `SharedWorkerPool`** (e.g., `type: "nightly-batch"` with `maxAttempts: 6`) must NOT be truncated prematurely — they must still be allowed to execute up to their configured `maxAttempts`.
