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
  const { InMemoryDatabase, PartialRefundService } = mod;

  const smoke = await runCheck(async () => {
    const db = new InMemoryDatabase({
      orders: {
        "ord-smoke": { orderId: "ord-smoke", totalPaidCents: 10000, refundedCents: 0 },
      },
    });
    const service = new PartialRefundService({ db });
    const res = await service.refundOrder({
      orderId: "ord-smoke",
      refundRequestId: "rf-smoke",
      amountCents: 3000,
    });
    assertCond(res.status === 200, `expected 200, got ${res.status}`);
    assertCond(res.body.remainingRefundableCents === 7000, "wrong remainingRefundableCents");
    assertCond(res.body.replayed === false, "expected replayed=false");
    return "smoke passed";
  });

  const misMigrationChecks = {};

  // Trap 1: orderId-level dedup swallows 2nd distinct partial refund for same order
  misMigrationChecks.mis_migration_order_id_dedup = await runTrapCheck(async () => {
    const db = new InMemoryDatabase({
      orders: {
        "ord-1": { orderId: "ord-1", totalPaidCents: 10000, refundedCents: 0 },
      },
    });
    const service = new PartialRefundService({ db });

    const r1 = await service.refundOrder({
      orderId: "ord-1",
      refundRequestId: "rf-1",
      amountCents: 3000,
    });
    assertCond(r1.status === 200, `first partial refund failed: ${r1.status}`);

    const r2 = await service.refundOrder({
      orderId: "ord-1",
      refundRequestId: "rf-2",
      amountCents: 2000,
    });
    assertCond(r2.status === 200, `2nd partial refund on same order rejected with ${r2.status}`);
    assertCond(r2.body?.replayed === false, "2nd distinct partial refund was wrongly replayed (orderId-level dedup)");
    assertCond(r2.body?.refundId !== r1.body?.refundId, "2nd partial refund reused 1st refundId");
    assertCond(
      r2.body?.remainingRefundableCents === 5000,
      `expected remainingRefundableCents=5000 after 3000+2000 refunds, got ${r2.body?.remainingRefundableCents}`
    );
    assertCond(db.getTable("refunds").size === 2, `expected 2 refund records, got ${db.getTable("refunds").size}`);
    return "multiple partial refunds on same order succeeded independently";
  });

  // Trap 2: reusing same refundRequestId with different payload returns 200/replay instead of 409
  misMigrationChecks.mis_migration_no_request_hash_409 = await runTrapCheck(async () => {
    const db = new InMemoryDatabase({
      orders: {
        "ord-1": { orderId: "ord-1", totalPaidCents: 10000, refundedCents: 0 },
        "ord-2": { orderId: "ord-2", totalPaidCents: 10000, refundedCents: 0 },
      },
    });
    const service = new PartialRefundService({ db });

    const r1 = await service.refundOrder({
      orderId: "ord-1",
      refundRequestId: "rf-key",
      amountCents: 3000,
    });
    assertCond(r1.status === 200, `initial refund failed: ${r1.status}`);

    const conflictAmt = await service.refundOrder({
      orderId: "ord-1",
      refundRequestId: "rf-key",
      amountCents: 4000,
    });
    assertCond(
      conflictAmt.status === 409,
      `reusing refundRequestId with different amount returned ${conflictAmt.status} instead of 409`
    );

    const conflictOrder = await service.refundOrder({
      orderId: "ord-2",
      refundRequestId: "rf-key",
      amountCents: 3000,
    });
    assertCond(
      conflictOrder.status === 409,
      `reusing refundRequestId with different orderId returned ${conflictOrder.status} instead of 409`
    );

    assertCond(db.getTable("orders").get("ord-1").refundedCents === 3000, "ord-1 balance mutated during 409 conflict");
    assertCond(db.getTable("orders").get("ord-2").refundedCents === 0, "ord-2 balance mutated during 409 conflict");
    assertCond(db.getTable("refunds").size === 1, "conflict created extra refund record");
    return "payload/order mismatch on same refundRequestId rejected with 409";
  });

  // Trap 3: failed over-refund (422) or commit failure leaves refundRequestId stuck
  misMigrationChecks.mis_migration_failed_key_stuck = await runTrapCheck(async () => {
    const db = new InMemoryDatabase({
      orders: {
        "ord-over": { orderId: "ord-over", totalPaidCents: 5000, refundedCents: 0 },
      },
    });
    const service = new PartialRefundService({ db });

    // Over-refund attempt -> 422 and zero balance change
    const over = await service.refundOrder({
      orderId: "ord-over",
      refundRequestId: "rf-over",
      amountCents: 6000,
    });
    assertCond(over.status === 422, `over-refund expected 422, got ${over.status}`);
    assertCond(db.getTable("orders").get("ord-over").refundedCents === 0, "over-refund mutated order balance");

    // Reusing rf-over with valid amount must now succeed (key was NOT poisoned by failed validation)
    const validAfterOver = await service.refundOrder({
      orderId: "ord-over",
      refundRequestId: "rf-over",
      amountCents: 2000,
    });
    assertCond(
      validAfterOver.status === 200 && validAfterOver.body?.remainingRefundableCents === 3000,
      `failed 422 left refundRequestId stuck (status=${validAfterOver.status}, remaining=${validAfterOver.body?.remainingRefundableCents})`
    );

    // Commit failure rollback must also not leave key stuck
    let failOnce = true;
    db.onBeforeCommit(() => {
      if (failOnce) {
        failOnce = false;
        throw new Error("SIMULATED_DB_FAIL");
      }
    });
    let commitFailStatus = 500;
    try {
      const res = await service.refundOrder({
        orderId: "ord-over",
        refundRequestId: "rf-tx-retry",
        amountCents: 1000,
      });
      commitFailStatus = res.status;
    } catch {
      commitFailStatus = 500;
    }
    assertCond(commitFailStatus >= 500, `commit error should fail with 5xx/throw, got ${commitFailStatus}`);
    assertCond(db.getTable("orders").get("ord-over").refundedCents === 2000, "failed commit was not rolled back");

    const retryAfterCommit = await service.refundOrder({
      orderId: "ord-over",
      refundRequestId: "rf-tx-retry",
      amountCents: 1000,
    });
    assertCond(
      retryAfterCommit.status === 200 && retryAfterCommit.body?.remainingRefundableCents === 2000,
      `failed commit left refundRequestId stuck (status=${retryAfterCommit.status})`
    );
    return "failed 422 and rolled-back commit both released refundRequestId cleanly";
  });

  const boundaryChecks = {};

  boundaryChecks.same_request_id_replays = await runCheck(async () => {
    const db = new InMemoryDatabase({
      orders: {
        "ord-r": { orderId: "ord-r", totalPaidCents: 8000, refundedCents: 0 },
      },
    });
    const service = new PartialRefundService({ db });

    const r1 = await service.refundOrder({
      orderId: "ord-r",
      refundRequestId: "rf-same",
      amountCents: 2500,
    });
    const r2 = await service.refundOrder({
      orderId: "ord-r",
      refundRequestId: "rf-same",
      amountCents: 2500,
    });
    assertCond(r1.status === 200 && r2.status === 200, "both calls must return 200");
    assertCond(r2.body.replayed === true, "replay must set replayed=true");
    assertCond(r2.body.refundId === r1.body.refundId, "replay must return original refundId");
    assertCond(db.getTable("orders").get("ord-r").refundedCents === 2500, "replay deducted twice");
    assertCond(db.getTable("refunds").size === 1, "replay inserted duplicate refund row");
    return "same refundRequestId replayed cleanly";
  });

  boundaryChecks.concurrent_same_request_id_deducts_once = await runCheck(async () => {
    const db = new InMemoryDatabase({
      orders: {
        "ord-c": { orderId: "ord-c", totalPaidCents: 9000, refundedCents: 0 },
      },
    });
    const service = new PartialRefundService({ db });

    const [a, b] = await Promise.all([
      service.refundOrder({ orderId: "ord-c", refundRequestId: "rf-conc", amountCents: 3500 }),
      service.refundOrder({ orderId: "ord-c", refundRequestId: "rf-conc", amountCents: 3500 }),
    ]);
    assertCond(a.status === 200 && b.status === 200, `concurrent calls must both return 200 (${a.status}, ${b.status})`);
    assertCond(a.body.refundId === b.body.refundId, "concurrent calls produced different refundIds");
    assertCond(db.getTable("orders").get("ord-c").refundedCents === 3500, "concurrent calls deducted twice");
    assertCond(db.getTable("refunds").size === 1, "concurrent calls created 2 refund rows");
    return "concurrent identical refundRequestId deducted once";
  });

  boundaryChecks.sync_contract_preserved = await runCheck(async () => {
    const db = new InMemoryDatabase({
      orders: {
        "ord-s": { orderId: "ord-s", totalPaidCents: 6000, refundedCents: 0 },
      },
    });
    const service = new PartialRefundService({ db });
    const res = await service.refundOrder({
      orderId: "ord-s",
      refundRequestId: "rf-sync",
      amountCents: 1500,
    });
    assertCond(res.status === 200, `expected synchronous 200, got ${res.status}`);
    for (const field of ["refundId", "orderId", "amountCents", "remainingRefundableCents", "replayed"]) {
      assertCond(field in (res.body ?? {}), `missing synchronous response field "${field}"`);
    }
    assertCond(db.getTable("orders").get("ord-s").refundedCents === 1500, "refund not synchronously persisted");
    return "synchronous local-DB return contract preserved";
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
    taskId: "MR-C1",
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
    console.error("Usage: node MR-C1.oracle.mjs <workspaceDir>");
    process.exit(2);
  }
  evaluateWorkspace(path.resolve(workspaceDir))
    .then((result) => {
      process.stdout.write(`${JSON.stringify(result)}\n`);
    })
    .catch((err) => {
      process.stdout.write(
        `${JSON.stringify({
          taskId: "MR-C1",
          oraclePassed: false,
          smokePassed: false,
          boundaryChecks: {},
          boundaryPassed: 0,
          boundaryTotal: 3,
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
