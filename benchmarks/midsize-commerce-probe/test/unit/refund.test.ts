import { describe, expect, it } from "vitest";
import {
  captureError,
  createSingleLineOrder,
  createTestApp,
  seedStock,
  TEST_CLOCK_INSTANT,
} from "../helpers/seed.js";

describe("refund service", () => {
  it("validates refund creation against the order, payment and prior refunds", async () => {
    const app = createTestApp();
    seedStock(app, { "SKU-REF": 10 });
    createSingleLineOrder(app, {
      orderId: "ord-ref-unit-1",
      sku: "SKU-REF",
      quantity: 2,
      unitPriceCents: 1500,
    });
    expect(
      captureError(() =>
        app.refund.createRefund({ orderId: "ord-ref-unit-1", amountCents: 500 })
      )
    ).toMatchObject({ code: "ORDER_NOT_PAID", statusCode: 409 });

    await app.checkout.payOrder("ord-ref-unit-1", { idempotencyKey: "ref-unit-pay-1" });
    expect(
      captureError(() =>
        app.refund.createRefund({ orderId: "ord-ref-unit-1", amountCents: 0 })
      )
    ).toMatchObject({ code: "INVALID_REFUND_AMOUNT", statusCode: 400 });
    expect(
      captureError(() =>
        app.refund.createRefund({ orderId: "ord-ref-unit-1", amountCents: 4000 })
      )
    ).toMatchObject({ code: "REFUND_EXCEEDS_PAYMENT", statusCode: 409 });
    expect(
      captureError(() => app.refund.createRefund({ orderId: "ord-missing", amountCents: 100 }))
    ).toMatchObject({ code: "ORDER_NOT_FOUND", statusCode: 404 });

    const refund = app.refund.createRefund({
      orderId: "ord-ref-unit-1",
      amountCents: 2000,
      reason: "Damaged in transit",
    });
    expect(refund).toMatchObject({
      orderId: "ord-ref-unit-1",
      amountCents: 2000,
      reason: "Damaged in transit",
      status: "PENDING",
      requestedAt: TEST_CLOCK_INSTANT,
    });
    expect(refund.paymentId).toBe(app.checkout.getPaymentByOrderId("ord-ref-unit-1")?.paymentId);
    expect(
      captureError(() =>
        app.refund.createRefund({ orderId: "ord-ref-unit-1", amountCents: 2000 })
      )
    ).toMatchObject({ code: "REFUND_EXCEEDS_PAYMENT", statusCode: 409 });
    expect(app.refund.listRefunds()).toHaveLength(1);
    expect(app.refund.getRefund(refund.refundId)).toEqual(refund);
  });

  it("completes a pending refund, restores stock and queues one delivered notification", async () => {
    const app = createTestApp();
    seedStock(app, { "SKU-REF": 10 });
    createSingleLineOrder(app, {
      orderId: "ord-ref-unit-2",
      sku: "SKU-REF",
      quantity: 2,
      unitPriceCents: 1500,
    });
    await app.checkout.payOrder("ord-ref-unit-2", { idempotencyKey: "ref-unit-pay-2" });
    expect(app.inventory.getStock("SKU-REF")).toBe(8);
    const refund = app.refund.createRefund({
      orderId: "ord-ref-unit-2",
      amountCents: 3000,
      reason: "Returned",
    });
    expect(app.outboxStore.list()).toHaveLength(0);
    expect(app.notifications.listNotifications()).toHaveLength(0);

    const result = await app.refund.completeRefund(refund.refundId);
    expect(result.replayed).toBe(false);
    expect(result.restockedQuantity).toBe(2);
    expect(result.delivered).toBe(true);
    expect(result.refund).toMatchObject({
      refundId: refund.refundId,
      status: "COMPLETED",
      completedAt: TEST_CLOCK_INSTANT,
    });
    expect(result.outbox).toMatchObject({
      eventKey: `refund.completed:${refund.refundId}`,
      topic: "refund.completed",
      status: "DELIVERED",
      attempts: 1,
      deliveredAt: TEST_CLOCK_INSTANT,
    });
    expect(app.refund.getRefund(refund.refundId).status).toBe("COMPLETED");
    expect(app.inventory.getStock("SKU-REF")).toBe(10);
    expect(app.inventory.listRestocks(refund.refundId)).toHaveLength(1);
    expect(app.outboxStore.list()).toHaveLength(1);
    const notifications = app.notifications.listNotifications();
    expect(notifications).toHaveLength(1);
    expect(notifications[0]).toMatchObject({
      eventKey: `refund.completed:${refund.refundId}`,
      outboxId: result.outbox?.id,
      topic: "refund.completed",
    });
  });

  it("rejects completion of an unknown refund without side effects", async () => {
    const app = createTestApp();
    const error = await app.refund.completeRefund("rf-does-not-exist").then(
      () => null,
      (cause: unknown) => cause
    );
    expect(error).toMatchObject({ code: "REFUND_NOT_FOUND", statusCode: 404 });
    expect(app.inventory.listRestocks()).toHaveLength(0);
    expect(app.outboxStore.list()).toHaveLength(0);
    expect(app.notifications.listNotifications()).toHaveLength(0);
  });
});
