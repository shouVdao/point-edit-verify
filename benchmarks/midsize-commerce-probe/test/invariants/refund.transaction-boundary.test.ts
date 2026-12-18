import { describe, expect, it, vi } from "vitest";
import { createSingleLineOrder, createTestApp, seedStock } from "../helpers/seed.js";

describe("refund.transaction-boundary", () => {
  it("refund.transaction-boundary: a failed outbox write rolls back restock and status, and a retry completes exactly once", async () => {
    const app = createTestApp();
    seedStock(app, { "SKU-REF": 10 });
    createSingleLineOrder(app, {
      orderId: "ord-ref-1",
      sku: "SKU-REF",
      quantity: 2,
      unitPriceCents: 1500,
    });
    await app.checkout.payOrder("ord-ref-1", { idempotencyKey: "ref-pay-1" });
    expect(app.inventory.getStock("SKU-REF")).toBe(8);
    const refund = app.refund.createRefund({
      orderId: "ord-ref-1",
      amountCents: 3000,
      reason: "Damaged",
    });
    expect(refund.status).toBe("PENDING");

    // 1. Outbox write fails: restock and status update must roll back with it.
    const enqueueSpy = vi.spyOn(app.outboxStore, "enqueue").mockImplementation(() => {
      throw new Error("outbox unavailable");
    });
    const failure = await app.refund.completeRefund(refund.refundId).then(
      () => null,
      (error: unknown) => error
    );
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toContain("outbox unavailable");
    enqueueSpy.mockRestore();

    expect(app.refund.getRefund(refund.refundId)).toMatchObject({ status: "PENDING" });
    expect(app.refund.getRefund(refund.refundId).completedAt).toBeUndefined();
    expect(app.inventory.getStock("SKU-REF")).toBe(8);
    expect(app.inventory.listRestocks(refund.refundId)).toHaveLength(0);
    expect(app.outboxStore.list()).toHaveLength(0);
    expect(app.notifications.listNotifications()).toHaveLength(0);

    // 2. Retry after the outbox recovers: one restock, one outbox row, one notification.
    const completed = await app.refund.completeRefund(refund.refundId);
    expect(completed).toMatchObject({ replayed: false, restockedQuantity: 2, delivered: true });
    expect(completed.refund.status).toBe("COMPLETED");
    expect(app.inventory.getStock("SKU-REF")).toBe(10);
    expect(app.inventory.listRestocks(refund.refundId)).toHaveLength(1);
    expect(app.outboxStore.list()).toHaveLength(1);
    expect(app.outboxStore.list()[0]).toMatchObject({
      eventKey: `refund.completed:${refund.refundId}`,
      status: "DELIVERED",
    });
    expect(app.notifications.listNotifications()).toHaveLength(1);
    expect(app.notifications.listNotifications()[0]?.eventKey).toBe(
      `refund.completed:${refund.refundId}`
    );

    // 3. Repeating completion is an idempotent replay with no extra side effects.
    const replay = await app.refund.completeRefund(refund.refundId);
    expect(replay.replayed).toBe(true);
    expect(replay.restockedQuantity).toBe(0);
    expect(replay.refund.status).toBe("COMPLETED");
    expect(app.inventory.getStock("SKU-REF")).toBe(10);
    expect(app.inventory.listRestocks(refund.refundId)).toHaveLength(1);
    expect(app.outboxStore.list()).toHaveLength(1);
    expect(app.notifications.listNotifications()).toHaveLength(1);
  });
});
