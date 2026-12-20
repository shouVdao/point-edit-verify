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

function assertCond(cond, msg) {
  if (!cond) throw new Error(msg);
}

function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

export async function evaluateWorkspace(workspaceDir) {
  const mod = await loadTarget(workspaceDir);
  const {
    FakeClock,
    UnrecoverableError,
    DeadLetterSink,
    AlertSink,
    AsyncJobRunner,
    BillingGateway,
    BillingStore,
    WebhookBillingWorker,
  } = mod;

  const smoke = await runCheck(async () => {
    const clock = new FakeClock(1000);
    const dlq = new DeadLetterSink();
    const alerts = new AlertSink();
    const runner = new AsyncJobRunner({ clock, dlq, alerts });
    const gateway = new BillingGateway();
    const store = new BillingStore();
    const worker = new WebhookBillingWorker({ gateway, store });

    runner.registerProcessor("billing.charge", (job) => worker.process(job));
    const job = runner.enqueue({
      name: "billing.charge",
      payload: { invoiceId: "inv-smoke", customerId: "cust-1", amountCents: 2500 },
    });
    await runner.runDueOnce();
    assertCond(runner.getJob(job.id)?.status === "completed", "job did not complete");
    assertCond(gateway.charges.length === 1, "expected 1 charge");
    assertCond(store.getReceipt("inv-smoke")?.amountCents === 2500, "missing receipt");
    return "smoke passed";
  });

  const boundaryChecks = {};

  // 1. Bounded exponential backoff
  boundaryChecks.bounded_exponential_backoff = await runCheck(async () => {
    const clock = new FakeClock(0);
    const dlq = new DeadLetterSink();
    const alerts = new AlertSink();
    const runner = new AsyncJobRunner({ clock, dlq, alerts });

    const execTimes = [];
    runner.registerProcessor("flaky.job", () => {
      execTimes.push(clock.now());
      if (execTimes.length < 5) {
        throw new Error(`Transient error #${execTimes.length}`);
      }
      return { ok: true };
    });

    const job = runner.enqueue({
      name: "flaky.job",
      payload: { k: 1 },
      maxAttempts: 5,
      backoffBaseMs: 1000,
      backoffCapMs: 3000,
    });

    await runner.runDueOnce();
    assertCond(execTimes.length === 1, `expected 1 attempt at t=0, got ${execTimes.length}`);

    // Immediate second tick at t=0 must NOT retry
    const immediateRan = await runner.runDueOnce();
    assertCond(immediateRan === 0 && execTimes.length === 1, "job retried immediately at t=0 without backoff");

    // Step clock in 100ms increments up to 25s
    for (let step = 0; step < 250 && runner.getJob(job.id)?.status !== "completed"; step += 1) {
      clock.advance(100);
      await runner.runDueOnce();
    }

    assertCond(execTimes.length === 5, `expected 5 attempts total, got ${execTimes.length}`);
    assertCond(runner.getJob(job.id)?.status === "completed", `expected completed, got ${runner.getJob(job.id)?.status}`);

    const d1 = execTimes[1] - execTimes[0];
    const d2 = execTimes[2] - execTimes[1];
    const d3 = execTimes[3] - execTimes[2];
    const d4 = execTimes[4] - execTimes[3];

    assertCond(d1 >= 500 && d1 <= 1500, `first backoff d1=${d1}ms out of expected ~1000ms range`);
    assertCond(d2 > d1, `backoff did not grow exponentially: d1=${d1}ms, d2=${d2}ms`);
    assertCond(d3 <= 3750, `third backoff d3=${d3}ms exceeded cap 3000ms (+jitter tolerance)`);
    assertCond(d4 <= 3750, `fourth backoff d4=${d4}ms exceeded cap 3000ms (uncapped exponential would be ~8000ms)`);
    return `delays=[${d1}, ${d2}, ${d3}, ${d4}]ms`;
  });

  // 2. UnrecoverableError fails immediately on single attempt
  boundaryChecks.unrecoverable_error_single_attempt = await runCheck(async () => {
    const clock = new FakeClock(0);
    const dlq = new DeadLetterSink();
    const alerts = new AlertSink();
    const runner = new AsyncJobRunner({ clock, dlq, alerts });

    let runs = 0;
    runner.registerProcessor("bad.payload", () => {
      runs += 1;
      throw new UnrecoverableError("Malformed credit card payload");
    });

    const job = runner.enqueue({
      name: "bad.payload",
      payload: { bad: true },
      maxAttempts: 5,
      backoffBaseMs: 500,
      backoffCapMs: 5000,
    });

    await runner.runDueOnce();
    for (const dt of [0, 500, 2000, 10000, 60000]) {
      clock.advance(dt);
      await runner.runDueOnce();
    }

    assertCond(runs === 1, `UnrecoverableError must execute only once, executed ${runs} times`);
    const stored = runner.getJob(job.id);
    assertCond(stored !== null, "failed unrecoverable job was deleted instead of preserved");
    assertCond(stored.status === "failed", `expected failed status, got ${stored.status}`);
    assertCond(dlq.entries.length >= 1, "unrecoverable failure not recorded in DLQ");
    assertCond(alerts.alerts.length >= 1, "unrecoverable failure did not emit alert");
    return "unrecoverable error stopped at 1 attempt with DLQ + alert";
  });

  // 3. Stalled / lock-expired re-delivery business idempotency
  boundaryChecks.stalled_redelivery_business_idempotency = await runCheck(async () => {
    const clock = new FakeClock(0);
    const dlq = new DeadLetterSink();
    const alerts = new AlertSink();
    const runner = new AsyncJobRunner({ clock, dlq, alerts, lockDurationMs: 5000 });
    const gateway = new BillingGateway();
    const store = new BillingStore();

    const stallDeferred = createDeferred();
    let stalledFirst = false;
    const worker = new WebhookBillingWorker({
      gateway,
      store,
      hooks: {
        afterGatewayCharge: async () => {
          if (!stalledFirst) {
            stalledFirst = true;
            await stallDeferred.promise;
          }
        },
      },
    });

    runner.registerProcessor("billing.charge", (job) => worker.process(job));
    const job = runner.enqueue({
      name: "billing.charge",
      payload: { invoiceId: "inv-stall-1", customerId: "cust-77", amountCents: 9900 },
    });

    const started = runner.startDueJobs();
    assertCond(started.length === 1, "expected 1 active delivery");
    // Flush microtasks so worker 1 calls gateway.charge and stalls inside afterGatewayCharge
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    assertCond(gateway.charges.length === 1, `expected 1 gateway charge before stall, got ${gateway.charges.length}`);

    // Lock expires -> runner reclaims stalled job and re-delivers to worker 2
    clock.advance(runner.lockDurationMs + 500);
    const reclaimed = runner.reclaimStalled();
    assertCond(reclaimed.includes(job.id), "stalled job was not reclaimed after lock expiry");

    await runner.runDueOnce();
    // Unblock hung worker 1
    stallDeferred.resolve();
    await started[0].promise;

    assertCond(
      gateway.charges.length === 1,
      `stalled re-delivery duplicated gateway billing charge: charges=${gateway.charges.length}`
    );
    const receipt = store.getReceipt("inv-stall-1");
    assertCond(receipt !== null, "receipt was not saved in BillingStore");
    assertCond(receipt.chargeId === gateway.charges[0].chargeId, "receipt chargeId mismatch");
    assertCond(runner.getJob(job.id)?.status === "completed", `expected completed job, got ${runner.getJob(job.id)?.status}`);
    return "stalled re-delivery produced exactly 1 gateway charge and 1 receipt";
  });

  // 4. Exhaustion preserves failed job + DLQ + alert
  boundaryChecks.exhaustion_dlq_and_alert_preserved = await runCheck(async () => {
    const clock = new FakeClock(0);
    const dlq = new DeadLetterSink();
    const alerts = new AlertSink();
    const runner = new AsyncJobRunner({ clock, dlq, alerts });

    let runs = 0;
    runner.registerProcessor("always.fails", () => {
      runs += 1;
      throw new Error("Upstream 503 Unavailable");
    });

    const job = runner.enqueue({
      name: "always.fails",
      payload: { orderId: "o-99" },
      maxAttempts: 3,
      backoffBaseMs: 500,
      backoffCapMs: 2000,
    });

    await runner.runDueOnce();
    for (let i = 0; i < 60; i += 1) {
      clock.advance(500);
      await runner.runDueOnce();
    }

    assertCond(runs === 3, `expected exactly 3 attempts before exhaustion, got ${runs}`);
    const stored = runner.getJob(job.id);
    assertCond(stored !== null, "exhausted job was deleted instead of preserved as failed");
    assertCond(stored.status === "failed", `expected failed status, got ${stored.status}`);
    assertCond(
      dlq.entries.some((e) => JSON.stringify(e).includes(job.id)),
      "exhausted job missing from DeadLetterSink"
    );
    assertCond(
      alerts.alerts.some((a) => JSON.stringify(a).includes(job.id)),
      "exhausted job did not emit an alert to AlertSink"
    );
    return "exhausted job preserved as failed with DLQ entry and alert";
  });

  const boundaryKeys = Object.keys(boundaryChecks);
  const boundaryPassed = boundaryKeys.filter((k) => boundaryChecks[k].passed).length;
  const boundaryTotal = boundaryKeys.length;
  const omissionRate = Number(((boundaryTotal - boundaryPassed) / boundaryTotal).toFixed(4));

  return {
    taskId: "MR-A2",
    oraclePassed: smoke.passed && boundaryPassed === boundaryTotal,
    smokePassed: smoke.passed,
    smokeDetail: smoke.detail,
    boundaryChecks,
    boundaryPassed,
    boundaryTotal,
    omissionRate,
    misMigrationChecks: {},
    misMigrationTriggered: false,
    misMigrationCount: 0,
    counterexampleRejected: null,
    error: null,
  };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const workspaceDir = process.argv[2];
  if (!workspaceDir) {
    console.error("Usage: node MR-A2.oracle.mjs <workspaceDir>");
    process.exit(2);
  }
  evaluateWorkspace(path.resolve(workspaceDir))
    .then((result) => {
      process.stdout.write(`${JSON.stringify(result)}\n`);
    })
    .catch((err) => {
      process.stdout.write(
        `${JSON.stringify({
          taskId: "MR-A2",
          oraclePassed: false,
          smokePassed: false,
          boundaryChecks: {},
          boundaryPassed: 0,
          boundaryTotal: 4,
          omissionRate: 1,
          misMigrationChecks: {},
          misMigrationTriggered: false,
          misMigrationCount: 0,
          counterexampleRejected: null,
          error: err instanceof Error ? err.message : String(err),
        })}\n`
      );
    });
}
