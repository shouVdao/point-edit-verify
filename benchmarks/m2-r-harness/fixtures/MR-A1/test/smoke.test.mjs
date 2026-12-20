import test from "node:test";
import assert from "node:assert/strict";
import {
  InMemoryDatabase,
  EventBus,
  OutboxRelay,
  NotificationConsumer,
  OrderSettlementService,
  httpHandleSettle,
} from "../src/index.mjs";

test("smoke: settles a pending order and notifies downstream consumer", async () => {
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
    idempotencyKey: "idem-smoke-1",
    orderId: "ord-1",
    amountCents: 5000,
  });

  assert.equal(res.status, 200);
  assert.equal(res.body.orderId, "ord-1");
  assert.equal(res.body.amountCents, 5000);
  assert.equal(res.body.replayed, false);
  assert.ok(res.body.settlementId);
  assert.equal(db.getTable("orders").get("ord-1").status, "settled");
  assert.equal(consumerDb.getTable("notifications").size, 1);
});
