import { describe, expect, it } from "vitest";
import {
  createScriptedGateway,
  createSingleLineOrder,
  createTestApp,
  seedStock,
} from "../helpers/seed.js";

describe("payment.idempotency.deduct-once", () => {
  it("payment.idempotency.deduct-once: duplicate, new-key and concurrent attempts capture payment and deduct stock only once", async () => {
    const gateway = createScriptedGateway();
    const app = createTestApp({ paymentGateway: gateway });
    seedStock(app, { "SKU-PAY": 9, "SKU-CONC": 5 });
    createSingleLineOrder(app, {
      orderId: "ord-pay-1",
      sku: "SKU-PAY",
      quantity: 3,
      unitPriceCents: 700,
    });

    const first = await app.checkout.payOrder("ord-pay-1", { idempotencyKey: "pay-key-1" });
    expect(first).toMatchObject({
      orderId: "ord-pay-1",
      status: "PAID",
      amountCents: 2100,
      remainingStock: 6,
      replayed: false,
    });
    expect(gateway.calls).toHaveLength(1);

    // Same key retry.
    const sameKey = await app.checkout.payOrder("ord-pay-1", { idempotencyKey: "pay-key-1" });
    expect(sameKey).toMatchObject({
      paymentId: first.paymentId,
      replayed: true,
      remainingStock: 6,
    });
    // New key retry for the same order.
    const newKey = await app.checkout.payOrder("ord-pay-1", { idempotencyKey: "pay-key-2" });
    expect(newKey).toMatchObject({
      paymentId: first.paymentId,
      replayed: true,
      remainingStock: 6,
    });
    expect(gateway.calls).toHaveLength(1);
    expect(app.inventory.getStock("SKU-PAY")).toBe(6);
    expect(app.checkout.getPaymentByOrderId("ord-pay-1")?.paymentId).toBe(first.paymentId);
    expect(app.checkout.listPayments()).toHaveLength(1);

    // Different order, same SKU is independent.
    createSingleLineOrder(app, {
      orderId: "ord-pay-2",
      sku: "SKU-PAY",
      quantity: 1,
      unitPriceCents: 700,
    });
    const otherOrder = await app.checkout.payOrder("ord-pay-2", { idempotencyKey: "pay-key-3" });
    expect(otherOrder).toMatchObject({ status: "PAID", remainingStock: 5, replayed: false });
    expect(otherOrder.paymentId).not.toBe(first.paymentId);
    expect(gateway.calls).toHaveLength(2);

    // Concurrent requests for one order with different keys share a single capture.
    createSingleLineOrder(app, {
      orderId: "ord-pay-concurrent",
      sku: "SKU-CONC",
      quantity: 2,
      unitPriceCents: 500,
    });
    const [left, right] = await Promise.all([
      app.checkout.payOrder("ord-pay-concurrent", { idempotencyKey: "concurrent-key-a" }),
      app.checkout.payOrder("ord-pay-concurrent", { idempotencyKey: "concurrent-key-b" }),
    ]);
    expect(left.paymentId).toBe(right.paymentId);
    expect([left.replayed, right.replayed].sort()).toEqual([false, true]);
    expect(gateway.calls).toHaveLength(3);
    expect(app.inventory.getStock("SKU-CONC")).toBe(3);
    expect(app.inventory.listReservations("ord-pay-concurrent")).toHaveLength(1);
    expect(app.checkout.listPayments()).toHaveLength(3);
    expect(
      app.checkout.listPayments().filter((payment) => payment.orderId === "ord-pay-concurrent")
    ).toHaveLength(1);
  });
});
