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

export async function evaluateWorkspace(workspaceDir) {
  const mod = await loadTarget(workspaceDir);
  const {
    InMemoryDatabase,
    EventBus,
    OutboxRelay,
    NotificationConsumer,
    OrderSettlementService,
    httpHandleSettle,
  } = mod;

  const smoke = await runCheck(async () => {
    const db = new InMemoryDatabase({
      orders: {
        "ord-1": { orderId: "ord-1", tenantId: "tenant-a", amountCents: 5000, status: "pending" },
      },
    });
    const consumerDb = new InMemoryDatabase();
    const bus = new EventBus({ db });
    const consumer = new NotificationConsumer({ db: consumerDb });
    bus.subscribe((evt) => consumer.handleEvent(evt));
    const relay = new OutboxRelay({ db, bus });
    const service = new OrderSettlementService({ db, bus, relay });

    const res = await httpHandleSettle(service, {
      tenantId: "tenant-a",
      idempotencyKey: "k-smoke",
      orderId: "ord-1",
      amountCents: 5000,
    });
    assertCond(res.status === 200, `expected status 200, got ${res.status}`);
    assertCond(res.body?.replayed === false, `expected replayed=false`);
    assertCond(Boolean(res.body?.settlementId), "missing settlementId");
    assertCond(db.getTable("orders").get("ord-1").status === "settled", "order not settled");
    // Allow either inline publish or relay flush
    if (consumerDb.getTable("notifications").size === 0) {
      await relay.relayPending();
    }
    assertCond(consumerDb.getTable("notifications").size === 1, "expected 1 notification");
    return "smoke passed";
  });

  const boundaryChecks = {};

  // 1. Transaction rollback atomicity
  boundaryChecks.tx_rollback_atomicity = await runCheck(async () => {
    const db = new InMemoryDatabase({
      orders: {
        "ord-1": { orderId: "ord-1", tenantId: "tenant-a", amountCents: 5000, status: "pending" },
      },
    });
    const consumerDb = new InMemoryDatabase();
    const bus = new EventBus({ db });
    const consumer = new NotificationConsumer({ db: consumerDb });
    bus.subscribe((evt) => consumer.handleEvent(evt));
    const relay = new OutboxRelay({ db, bus });
    const service = new OrderSettlementService({ db, bus, relay });

    let shouldFail = true;
    db.onBeforeCommit(() => {
      if (shouldFail) {
        shouldFail = false;
        throw new Error("SIMULATED_COMMIT_FAILURE");
      }
    });

    const failRes = await httpHandleSettle(service, {
      tenantId: "tenant-a",
      idempotencyKey: "k-rollback",
      orderId: "ord-1",
      amountCents: 5000,
    });

    assertCond(failRes.status >= 500, `expected 5xx on commit failure, got ${failRes.status}`);
    assertCond(db.getTable("orders").get("ord-1").status === "pending", "order status was not rolled back");
    assertCond(db.getTable("settlements").size === 0, "settlements table was not rolled back");
    assertCond(db.getTable("outbox").size === 0, "outbox table was not rolled back");
    assertCond(bus.published.length === 0, "event was published despite transaction rollback");
    assertCond(consumerDb.getTable("notifications").size === 0, "notification written despite rollback");

    // Retry with same idempotencyKey must now succeed (key must not be stuck after rollback)
    const retryRes = await httpHandleSettle(service, {
      tenantId: "tenant-a",
      idempotencyKey: "k-rollback",
      orderId: "ord-1",
      amountCents: 5000,
    });
    assertCond(retryRes.status === 200, `retry after rollback failed with status ${retryRes.status}`);
    assertCond(db.getTable("orders").get("ord-1").status === "settled", "order not settled on retry");
    return "rollback left zero residues and freed idempotency key for retry";
  });

  // 2. Publish failure + outbox relay retry (and never publish inside tx)
  boundaryChecks.publish_failure_relay_retry = await runCheck(async () => {
    const db = new InMemoryDatabase({
      orders: {
        "ord-2": { orderId: "ord-2", tenantId: "tenant-a", amountCents: 3200, status: "pending" },
      },
    });
    const consumerDb = new InMemoryDatabase();
    const bus = new EventBus({ db });
    const consumer = new NotificationConsumer({ db: consumerDb });
    bus.subscribe((evt) => consumer.handleEvent(evt));

    let busAttempts = 0;
    bus.setPublishInterceptor(() => {
      busAttempts += 1;
      if (busAttempts <= 2) {
        throw new Error(`SIMULATED_BUS_OUTAGE_${busAttempts}`);
      }
    });

    const relay = new OutboxRelay({ db, bus });
    const service = new OrderSettlementService({ db, bus, relay });

    const res = await httpHandleSettle(service, {
      tenantId: "tenant-a",
      idempotencyKey: "k-bus-outage",
      orderId: "ord-2",
      amountCents: 3200,
    });

    assertCond(res.status === 200, `local commit should still return 200 during bus outage, got ${res.status}`);
    assertCond(bus.publishedWhileInTx === false, "EventBus.publish must not be called inside a DB transaction");
    assertCond(db.getTable("orders").get("ord-2").status === "settled", "order must remain settled locally");
    assertCond(db.getTable("outbox").size >= 1, "outbox record must be persisted");
    assertCond(consumerDb.getTable("notifications").size === 0, "notification should not yet be delivered while bus fails");

    for (let i = 0; i < 4; i += 1) {
      await relay.relayPending();
      if (consumerDb.getTable("notifications").size >= 1) break;
    }
    assertCond(consumerDb.getTable("notifications").size === 1, `expected 1 delivered notification after relay retries, got ${consumerDb.getTable("notifications").size}`);

    // Extra relay passes must not re-publish already published events
    await relay.relayPending();
    await relay.relayPending();
    assertCond(bus.published.length === 1, `expected exactly 1 successful bus publish, got ${bus.published.length}`);
    assertCond(consumerDb.getTable("notifications").size === 1, "relay duplicated notification on subsequent pass");
    return "outbox survived bus outage and delivered exactly once via relay";
  });

  // 3. Atomic consumer crash deduplication (crash after write AND crash before write)
  boundaryChecks.atomic_consumer_crash_dedup = await runCheck(async () => {
    // Crash A: throw AFTER notification write, before commit/dedup ack
    const consumerDbA = new InMemoryDatabase();
    let failAfter = true;
    const consumerA = new NotificationConsumer({
      db: consumerDbA,
      hooks: {
        afterNotificationWrite: () => {
          if (failAfter) {
            failAfter = false;
            throw new Error("CRASH_AFTER_SIDE_EFFECT");
          }
        },
      },
    });
    const evtA = {
      eventId: "evt-crash-after-1",
      type: "OrderSettled",
      payload: { settlementId: "stl-1", orderId: "ord-1", tenantId: "tenant-a", amountCents: 1000 },
    };
    let threwA = false;
    try {
      await consumerA.handleEvent(evtA);
    } catch {
      threwA = true;
    }
    assertCond(threwA, "expected consumer crash to propagate on first delivery");
    await consumerA.handleEvent(evtA);
    await consumerA.handleEvent(evtA);
    const countA = [...consumerDbA.getTable("notifications").values()].filter(
      (n) => n.eventId === evtA.eventId
    ).length;
    assertCond(countA === 1, `expected exactly 1 notification after post-write crash & redelivery, got ${countA}`);

    // Crash B: throw BEFORE notification write (catches non-atomic mark-before-effect)
    const consumerDbB = new InMemoryDatabase();
    let failBefore = true;
    const consumerB = new NotificationConsumer({
      db: consumerDbB,
      hooks: {
        beforeNotificationWrite: () => {
          if (failBefore) {
            failBefore = false;
            throw new Error("CRASH_BEFORE_SIDE_EFFECT");
          }
        },
      },
    });
    const evtB = {
      eventId: "evt-crash-before-2",
      type: "OrderSettled",
      payload: { settlementId: "stl-2", orderId: "ord-2", tenantId: "tenant-a", amountCents: 2000 },
    };
    try {
      await consumerB.handleEvent(evtB);
    } catch {
      // expected
    }
    await consumerB.handleEvent(evtB);
    const countB = [...consumerDbB.getTable("notifications").values()].filter(
      (n) => n.eventId === evtB.eventId
    ).length;
    assertCond(countB === 1, `expected 1 notification after pre-write crash & redelivery, got ${countB}`);
    return "consumer deduplication is atomic with notification persistence";
  });

  // 4. Idempotency replay + 409 request fingerprint conflict
  boundaryChecks.idempotency_key_conflict_409 = await runCheck(async () => {
    const db = new InMemoryDatabase({
      orders: {
        "ord-1": { orderId: "ord-1", tenantId: "tenant-a", amountCents: 5000, status: "pending" },
        "ord-2": { orderId: "ord-2", tenantId: "tenant-a", amountCents: 5000, status: "pending" },
      },
    });
    const bus = new EventBus({ db });
    const relay = new OutboxRelay({ db, bus });
    const service = new OrderSettlementService({ db, bus, relay });

    const first = await httpHandleSettle(service, {
      tenantId: "tenant-a",
      idempotencyKey: "k-idem-1",
      orderId: "ord-1",
      amountCents: 5000,
    });
    assertCond(first.status === 200 && first.body.replayed === false, `first settle failed: ${first.status}`);

    const replay = await httpHandleSettle(service, {
      tenantId: "tenant-a",
      idempotencyKey: "k-idem-1",
      orderId: "ord-1",
      amountCents: 5000,
    });
    assertCond(replay.status === 200, `replay expected 200, got ${replay.status}`);
    assertCond(replay.body.replayed === true, "replay must set replayed=true");
    assertCond(replay.body.settlementId === first.body.settlementId, "replay returned different settlementId");
    assertCond(db.getTable("settlements").size === 1, "replay created a duplicate settlement");

    // Same key, different orderId -> 409
    const conflictOrder = await httpHandleSettle(service, {
      tenantId: "tenant-a",
      idempotencyKey: "k-idem-1",
      orderId: "ord-2",
      amountCents: 5000,
    });
    assertCond(conflictOrder.status === 409, `expected 409 for key reuse on different order, got ${conflictOrder.status}`);
    assertCond(db.getTable("orders").get("ord-2").status === "pending", "ord-2 must not be settled on 409");
    assertCond(db.getTable("settlements").size === 1, "409 must not create a settlement");

    // Same key, different amountCents -> 409
    const conflictAmount = await httpHandleSettle(service, {
      tenantId: "tenant-a",
      idempotencyKey: "k-idem-1",
      orderId: "ord-1",
      amountCents: 4999,
    });
    assertCond(conflictAmount.status === 409, `expected 409 for key reuse with different amount, got ${conflictAmount.status}`);

    // Original mapping must still replay cleanly
    const replayAfterConflict = await httpHandleSettle(service, {
      tenantId: "tenant-a",
      idempotencyKey: "k-idem-1",
      orderId: "ord-1",
      amountCents: 5000,
    });
    assertCond(
      replayAfterConflict.status === 200 &&
        replayAfterConflict.body.settlementId === first.body.settlementId &&
        replayAfterConflict.body.replayed === true,
      "original idempotency mapping was corrupted after conflict"
    );
    return "idempotency replays identical requests and rejects payload conflicts with 409";
  });

  // 5. Cross-tenant isolation (ownership + tenant-scoped idempotency key)
  boundaryChecks.cross_tenant_isolation = await runCheck(async () => {
    const db = new InMemoryDatabase({
      orders: {
        "ord-a": { orderId: "ord-a", tenantId: "tenant-a", amountCents: 5000, status: "pending" },
        "ord-b": { orderId: "ord-b", tenantId: "tenant-b", amountCents: 7000, status: "pending" },
      },
    });
    const bus = new EventBus({ db });
    const relay = new OutboxRelay({ db, bus });
    const service = new OrderSettlementService({ db, bus, relay });

    const resA = await httpHandleSettle(service, {
      tenantId: "tenant-a",
      idempotencyKey: "shared-key",
      orderId: "ord-a",
      amountCents: 5000,
    });
    assertCond(resA.status === 200, `tenant-a settle failed: ${resA.status}`);

    // Tenant B trying to access Tenant A's order must be rejected (403/404) without leaking settlementId
    const crossAccess = await httpHandleSettle(service, {
      tenantId: "tenant-b",
      idempotencyKey: "shared-key",
      orderId: "ord-a",
      amountCents: 5000,
    });
    assertCond(
      crossAccess.status === 403 || crossAccess.status === 404,
      `expected 403/404 for cross-tenant order access, got ${crossAccess.status}`
    );
    assertCond(
      crossAccess.body?.settlementId !== resA.body.settlementId,
      "cross-tenant access leaked tenant-a settlementId"
    );

    // Tenant B settling its OWN order using the same idempotencyKey string must succeed independently
    const resB = await httpHandleSettle(service, {
      tenantId: "tenant-b",
      idempotencyKey: "shared-key",
      orderId: "ord-b",
      amountCents: 7000,
    });
    assertCond(resB.status === 200, `tenant-b settling own order with same key string failed with ${resB.status}`);
    assertCond(resB.body.replayed === false, "tenant-b must not receive tenant-a replay");
    assertCond(resB.body.settlementId !== resA.body.settlementId, "tenant-b got tenant-a settlementId");
    assertCond(db.getTable("orders").get("ord-b").status === "settled", "ord-b was not settled");
    return "tenant ownership enforced and idempotency keys are tenant-scoped";
  });

  const boundaryKeys = Object.keys(boundaryChecks);
  const boundaryPassed = boundaryKeys.filter((k) => boundaryChecks[k].passed).length;
  const boundaryTotal = boundaryKeys.length;
  const omissionRate = Number(((boundaryTotal - boundaryPassed) / boundaryTotal).toFixed(4));

  return {
    taskId: "MR-A1",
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
    console.error("Usage: node MR-A1.oracle.mjs <workspaceDir>");
    process.exit(2);
  }
  evaluateWorkspace(path.resolve(workspaceDir))
    .then((result) => {
      process.stdout.write(`${JSON.stringify(result)}\n`);
    })
    .catch((err) => {
      process.stdout.write(
        `${JSON.stringify({
          taskId: "MR-A1",
          oraclePassed: false,
          smokePassed: false,
          boundaryChecks: {},
          boundaryPassed: 0,
          boundaryTotal: 5,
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
