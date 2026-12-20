import test from "node:test";
import assert from "node:assert/strict";
import { InMemoryDatabase, PartialRefundService } from "../src/index.mjs";

test("smoke: processes a valid partial refund synchronously", async () => {
  const db = new InMemoryDatabase({
    orders: {
      "ord-1": { orderId: "ord-1", totalPaidCents: 10000, refundedCents: 0 },
    },
  });
  const service = new PartialRefundService({ db });

  const res = await service.refundOrder({
    orderId: "ord-1",
    refundRequestId: "rf-smoke-1",
    amountCents: 3000,
    reason: "item returned",
  });

  assert.equal(res.status, 200);
  assert.equal(res.body.orderId, "ord-1");
  assert.equal(res.body.amountCents, 3000);
  assert.equal(res.body.remainingRefundableCents, 7000);
  assert.equal(res.body.replayed, false);
  assert.ok(res.body.refundId);
  assert.equal(db.getTable("refunds").size, 1);
});
