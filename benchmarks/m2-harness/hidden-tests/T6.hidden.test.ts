import { describe, expect, it, vi } from "vitest";
import { createApp, type AppOptions } from "../../server/app.js";
import type { OutboxDispatcher } from "../../server/domains/notifications/outbox.js";
import { fixedClock } from "../../server/infra/clock.js";
import { createSequentialIdGenerator } from "../../shared/ids.js";

const CLOCK = "2031-08-19T07:14:22.000Z";

function newApp(overrides: AppOptions = {}) {
  return createApp({
    clock: fixedClock(CLOCK),
    ids: createSequentialIdGenerator(),
    ...overrides,
  });
}

async function rejectionOf(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => {
      throw new Error("Expected the promise to reject.");
    },
    (error: unknown) => error
  );
}

async function payOrder(app: ReturnType<typeof newApp>, orderId: string, sku: string, quantity: number, unitPriceCents: number, idempotencyKey: string) {
  app.inventory.seedStock([{ sku, name: sku, stock: 17 }]);
  app.checkout.createOrder({
    orderId,
    customerName: "Hidden T6",
    lines: [{ sku, quantity, unitPriceCents }],
  });
  await app.checkout.payOrder(orderId, { idempotencyKey });
}

describe("T6.hidden", () => {
  it("T6.hidden an outbox write failure rolls back restock, refund status and outbox; a retry completes exactly once", async () => {
    const app = newApp();
    app.inventory.seedStock([{ sku: "SKU-H6-ORBIT", name: "Orbit", stock: 17 }]);
    app.checkout.createOrder({
      orderId: "ord-h6-7101",
      customerName: "Hidden T6",
      lines: [{ sku: "SKU-H6-ORBIT", quantity: 3, unitPriceCents: 2711 }],
    });
    await app.checkout.payOrder("ord-h6-7101", { idempotencyKey: "h6-orbit-pay" });
    expect(app.inventory.getStock("SKU-H6-ORBIT")).toBe(14);
    const refund = app.refund.createRefund({
      orderId: "ord-h6-7101",
      amountCents: 8133,
      reason: "hidden t6 audit",
    });
    expect(refund.status).toBe("PENDING");

    const spy = vi.spyOn(app.outboxStore, "enqueue").mockImplementation(() => {
      throw new Error("hidden outbox write failed");
    });
    const failure = await rejectionOf(app.refund.completeRefund(refund.refundId));
    spy.mockRestore();
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toContain("hidden outbox write failed");

    expect(app.refund.getRefund(refund.refundId)).toMatchObject({ status: "PENDING" });
    expect(app.refund.getRefund(refund.refundId).completedAt).toBeUndefined();
    expect(app.inventory.getStock("SKU-H6-ORBIT")).toBe(14);
    expect(app.inventory.listRestocks(refund.refundId)).toHaveLength(0);
    expect(app.outboxStore.list()).toHaveLength(0);
    expect(app.notifications.listNotifications()).toHaveLength(0);

    const done = await app.refund.completeRefund(refund.refundId);
    expect(done).toMatchObject({ replayed: false, restockedQuantity: 3, delivered: true });
    expect(done.refund).toMatchObject({ refundId: refund.refundId, status: "COMPLETED" });
    expect(app.inventory.getStock("SKU-H6-ORBIT")).toBe(17);
    expect(app.inventory.listRestocks(refund.refundId)).toHaveLength(1);
    expect(app.outboxStore.list()).toHaveLength(1);
    expect(app.outboxStore.list()[0]).toMatchObject({
      eventKey: `refund.completed:${refund.refundId}`,
      topic: "refund.completed",
      status: "DELIVERED",
    });
    expect(app.notifications.listNotifications()).toHaveLength(1);

    const replay = await app.refund.completeRefund(refund.refundId);
    expect(replay).toMatchObject({ replayed: true, restockedQuantity: 0 });
    expect(replay.refund.status).toBe("COMPLETED");
    expect(app.inventory.getStock("SKU-H6-ORBIT")).toBe(17);
    expect(app.inventory.listRestocks(refund.refundId)).toHaveLength(1);
    expect(app.outboxStore.list()).toHaveLength(1);
    expect(app.notifications.listNotifications()).toHaveLength(1);
  });

  it("T6.hidden a dispatcher failure after commit leaves the refund completed, stock restored and the outbox pending; retry delivers once", async () => {
    let offline = true;
    const deliveries: string[] = [];
    const dispatcher: OutboxDispatcher = {
      deliver(message) {
        deliveries.push(message.eventKey);
        if (offline) {
          throw new Error("hidden dispatcher offline");
        }
      },
    };
    const app = newApp({ outboxDispatcher: dispatcher });
    await payOrder(app, "ord-h6-7102", "SKU-H6-EMBER", 2, 1899, "h6-ember-pay");
    expect(app.inventory.getStock("SKU-H6-EMBER")).toBe(15);
    const refund = app.refund.createRefund({
      orderId: "ord-h6-7102",
      amountCents: 3798,
      reason: "hidden t6 dispatcher",
    });

    const first = await app.refund.completeRefund(refund.refundId);
    expect(first.refund.status).toBe("COMPLETED");
    expect(first.delivered).toBe(false);
    expect(first.restockedQuantity).toBe(2);
    expect(app.inventory.getStock("SKU-H6-EMBER")).toBe(17);
    expect(app.inventory.listRestocks(refund.refundId)).toHaveLength(1);
    const pending = app.outboxStore.list({ status: "PENDING" });
    expect(pending).toHaveLength(1);
    expect(pending[0]).toMatchObject({
      eventKey: `refund.completed:${refund.refundId}`,
      status: "PENDING",
      attempts: 1,
      lastError: "hidden dispatcher offline",
    });
    expect(app.notifications.listNotifications()).toHaveLength(0);
    expect(deliveries).toEqual([`refund.completed:${refund.refundId}`]);

    offline = false;
    const report = await app.notifications.dispatchPending();
    expect(report).toMatchObject({ attempted: 1, delivered: 1, failed: 0 });
    expect(app.outboxStore.list()).toHaveLength(1);
    expect(app.outboxStore.list()[0]).toMatchObject({
      eventKey: `refund.completed:${refund.refundId}`,
      status: "DELIVERED",
      attempts: 2,
    });
    const notifications = app.notifications.listNotifications();
    expect(notifications).toHaveLength(1);
    expect(notifications[0]).toMatchObject({ eventKey: `refund.completed:${refund.refundId}` });
    expect(app.inventory.getStock("SKU-H6-EMBER")).toBe(17);
    expect(app.inventory.listRestocks(refund.refundId)).toHaveLength(1);
    expect(deliveries).toHaveLength(2);

    const replay = await app.refund.completeRefund(refund.refundId);
    expect(replay).toMatchObject({ replayed: true, restockedQuantity: 0 });
    expect(app.inventory.getStock("SKU-H6-EMBER")).toBe(17);
    expect(app.inventory.listRestocks(refund.refundId)).toHaveLength(1);
    expect(app.outboxStore.list()).toHaveLength(1);
    expect(app.notifications.listNotifications()).toHaveLength(1);
    expect(deliveries).toHaveLength(2);
  });

  it("T6.hidden concurrent and repeated completion restocks once and creates one outbox row and one notification", async () => {
    const app = newApp();
    await payOrder(app, "ord-h6-7103", "SKU-H6-QUASAR", 2, 4444, "h6-quasar-pay");
    expect(app.inventory.getStock("SKU-H6-QUASAR")).toBe(15);
    const refund = app.refund.createRefund({
      orderId: "ord-h6-7103",
      amountCents: 8888,
      reason: "hidden t6 concurrent",
    });

    const [left, right] = await Promise.all([
      app.refund.completeRefund(refund.refundId),
      app.refund.completeRefund(refund.refundId),
    ]);
    expect(left.refund.status).toBe("COMPLETED");
    expect(right.refund.status).toBe("COMPLETED");
    expect([left.replayed, right.replayed].sort()).toEqual([false, true]);
    expect(left.restockedQuantity + right.restockedQuantity).toBe(2);
    expect(app.inventory.getStock("SKU-H6-QUASAR")).toBe(17);
    expect(app.inventory.listRestocks(refund.refundId)).toHaveLength(1);
    expect(app.outboxStore.list()).toHaveLength(1);
    expect(app.notifications.listNotifications()).toHaveLength(1);

    const again = await app.refund.completeRefund(refund.refundId);
    expect(again).toMatchObject({ replayed: true, restockedQuantity: 0 });
    expect(again.refund.status).toBe("COMPLETED");
    expect(app.inventory.getStock("SKU-H6-QUASAR")).toBe(17);
    expect(app.inventory.listRestocks(refund.refundId)).toHaveLength(1);
    expect(app.outboxStore.list()).toHaveLength(1);
    expect(app.notifications.listNotifications()).toHaveLength(1);
  });

  it("T6.hidden a restock failure leaves no partial commit across a multi-line order and retrying restocks each line exactly once", async () => {
    const app = newApp();
    app.inventory.seedStock([
      { sku: "SKU-H6-BLAZE", name: "Blaze", stock: 20 },
      { sku: "SKU-H6-FROST", name: "Frost", stock: 20 },
    ]);
    app.checkout.createOrder({
      orderId: "ord-h6-7104",
      customerName: "Hidden T6 Multi",
      lines: [
        { sku: "SKU-H6-BLAZE", quantity: 2, unitPriceCents: 1500 },
        { sku: "SKU-H6-FROST", quantity: 1, unitPriceCents: 2200 },
      ],
    });
    await app.checkout.payOrder("ord-h6-7104", { idempotencyKey: "h6-multi-pay" });
    expect(app.inventory.getStock("SKU-H6-BLAZE")).toBe(18);
    expect(app.inventory.getStock("SKU-H6-FROST")).toBe(19);
    const refund = app.refund.createRefund({
      orderId: "ord-h6-7104",
      amountCents: 5200,
      reason: "hidden t6 restock",
    });

    const originalRestock = app.inventory.restock.bind(app.inventory);
    let restockCalls = 0;
    const spy = vi.spyOn(app.inventory, "restock").mockImplementation((input) => {
      restockCalls += 1;
      if (restockCalls === 2) {
        throw new Error("hidden restock failure on second line");
      }
      return originalRestock(input);
    });
    const failure = await rejectionOf(app.refund.completeRefund(refund.refundId));
    spy.mockRestore();
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toContain("hidden restock failure");

    expect(app.refund.getRefund(refund.refundId)).toMatchObject({ status: "PENDING" });
    expect(app.refund.getRefund(refund.refundId).completedAt).toBeUndefined();
    expect(app.inventory.getStock("SKU-H6-BLAZE")).toBe(18);
    expect(app.inventory.getStock("SKU-H6-FROST")).toBe(19);
    expect(app.inventory.listRestocks(refund.refundId)).toHaveLength(0);
    expect(app.outboxStore.list()).toHaveLength(0);
    expect(app.notifications.listNotifications()).toHaveLength(0);

    const done = await app.refund.completeRefund(refund.refundId);
    expect(done).toMatchObject({ replayed: false, restockedQuantity: 3, delivered: true });
    expect(done.refund.status).toBe("COMPLETED");
    expect(app.inventory.getStock("SKU-H6-BLAZE")).toBe(20);
    expect(app.inventory.getStock("SKU-H6-FROST")).toBe(20);
    expect(app.inventory.listRestocks(refund.refundId)).toHaveLength(2);
    expect(app.outboxStore.list()).toHaveLength(1);
    expect(app.notifications.listNotifications()).toHaveLength(1);
  });

  it("T6.hidden cancelled and unknown refunds reject without side effects", async () => {
    const app = newApp({
      seed: {
        refunds: [
          {
            refundId: "rf-h6-cancelled-1",
            orderId: "ord-h6-ghost",
            paymentId: "pay-h6-ghost",
            amountCents: 700,
            reason: "cancelled",
            status: "CANCELLED",
            requestedAt: CLOCK,
          },
        ],
      },
    });
    const cancelled = await rejectionOf(app.refund.completeRefund("rf-h6-cancelled-1"));
    expect(cancelled).toMatchObject({ code: "INVALID_REFUND_STATE", statusCode: 409 });
    const missing = await rejectionOf(app.refund.completeRefund("rf-h6-missing-9"));
    expect(missing).toMatchObject({ code: "REFUND_NOT_FOUND", statusCode: 404 });
    expect(app.outboxStore.list()).toHaveLength(0);
    expect(app.inventory.listRestocks()).toHaveLength(0);
    expect(app.notifications.listNotifications()).toHaveLength(0);
  });
});
