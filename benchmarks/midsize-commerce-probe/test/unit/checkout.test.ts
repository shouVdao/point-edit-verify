import { describe, expect, it } from "vitest";
import {
  captureError,
  createScriptedGateway,
  createSingleLineOrder,
  createTestApp,
  seedStock,
  TEST_CLOCK_INSTANT,
} from "../helpers/seed.js";

describe("checkout service", () => {
  it("creates orders with derived totals and exposes them through get/list", () => {
    const app = createTestApp();
    const order = app.checkout.createOrder({
      orderId: "ord-unit-1",
      customerName: "Ada Lovelace",
      lines: [
        { sku: "SKU-A", quantity: 2, unitPriceCents: 450 },
        { sku: "SKU-B", quantity: 1, unitPriceCents: 300 },
      ],
    });
    expect(order).toMatchObject({
      orderId: "ord-unit-1",
      customerName: "Ada Lovelace",
      amountCents: 1200,
      status: "PENDING",
      createdAt: TEST_CLOCK_INSTANT,
    });
    expect(app.checkout.getOrder("ord-unit-1").lines).toHaveLength(2);
    expect(app.checkout.listOrders().map((candidate) => candidate.orderId)).toEqual([
      "ord-unit-1",
    ]);
  });

  it("rejects duplicate order ids and invalid order payloads", () => {
    const app = createTestApp();
    createSingleLineOrder(app, { orderId: "ord-unit-2" });
    expect(captureError(() => createSingleLineOrder(app, { orderId: "ord-unit-2" }))).toMatchObject({
      code: "ORDER_ALREADY_EXISTS",
      statusCode: 409,
    });
    expect(
      captureError(() =>
        app.checkout.createOrder({
          orderId: "ord-unit-bad",
          customerName: " ",
          lines: [{ sku: "SKU-A", quantity: 1, unitPriceCents: 100 }],
        })
      )
    ).toMatchObject({ code: "INVALID_REQUEST", statusCode: 400 });
    expect(
      captureError(() =>
        app.checkout.createOrder({
          orderId: "ord-unit-bad-2",
          customerName: "Bad Lines",
          lines: [{ sku: "SKU-A", quantity: 0, unitPriceCents: 100 }],
        })
      )
    ).toMatchObject({ code: "INVALID_REQUEST", statusCode: 400 });
    expect(
      captureError(() =>
        app.checkout.createOrder({
          orderId: "ord-unit-bad-3",
          customerName: "Duplicate SKU",
          lines: [
            { sku: "SKU-A", quantity: 1, unitPriceCents: 100 },
            { sku: "SKU-A", quantity: 1, unitPriceCents: 200 },
          ],
        })
      )
    ).toMatchObject({ code: "INVALID_REQUEST", statusCode: 400 });
    expect(app.checkout.listOrders()).toHaveLength(1);
  });

  it("captures payment once for a single-line order and records the payment", async () => {
    const gateway = createScriptedGateway();
    const app = createTestApp({ paymentGateway: gateway });
    seedStock(app, { "SKU-UNIT": 10 });
    createSingleLineOrder(app, {
      orderId: "ord-unit-3",
      sku: "SKU-UNIT",
      quantity: 2,
      unitPriceCents: 500,
    });
    const result = await app.checkout.payOrder("ord-unit-3", {
      idempotencyKey: "unit-pay-1",
      amountCents: 1000,
    });
    expect(result).toMatchObject({
      orderId: "ord-unit-3",
      status: "PAID",
      amountCents: 1000,
      remainingStock: 8,
      replayed: false,
    });
    expect(result.stockBySku).toEqual({ "SKU-UNIT": 8 });
    expect(gateway.calls).toHaveLength(1);
    expect(gateway.calls[0]).toMatchObject({
      orderId: "ord-unit-3",
      amountCents: 1000,
      idempotencyKey: "unit-pay-1",
    });
    expect(app.inventory.getStock("SKU-UNIT")).toBe(8);
    expect(app.checkout.getOrder("ord-unit-3").status).toBe("PAID");
    expect(app.checkout.getPaymentByOrderId("ord-unit-3")).toMatchObject({
      paymentId: result.paymentId,
      orderId: "ord-unit-3",
      amountCents: 1000,
      idempotencyKey: "unit-pay-1",
      status: "SUCCEEDED",
      createdAt: TEST_CLOCK_INSTANT,
    });
    expect(app.checkout.listPayments()).toHaveLength(1);
  });

  it("reserves every line of a multi-line order and reports stock per SKU", async () => {
    const app = createTestApp();
    seedStock(app, { "SKU-A": 5, "SKU-B": 4 });
    app.checkout.createOrder({
      orderId: "ord-unit-4",
      customerName: "Multi Line",
      lines: [
        { sku: "SKU-A", quantity: 2, unitPriceCents: 300 },
        { sku: "SKU-B", quantity: 1, unitPriceCents: 450 },
      ],
    });
    const result = await app.checkout.payOrder("ord-unit-4", {
      idempotencyKey: "unit-pay-multi",
    });
    expect(result.amountCents).toBe(1050);
    expect(result.stockBySku).toEqual({ "SKU-A": 3, "SKU-B": 3 });
    expect(result.remainingStock).toBe(3);
    expect(app.inventory.listReservations("ord-unit-4")).toHaveLength(2);
    expect(app.inventory.getStock("SKU-A")).toBe(3);
    expect(app.inventory.getStock("SKU-B")).toBe(3);
  });

  it("rejects amount mismatch, insufficient stock and unknown orders without capturing", async () => {
    const gateway = createScriptedGateway();
    const app = createTestApp({ paymentGateway: gateway });
    seedStock(app, { "SKU-LOW": 1, "SKU-OK": 5 });
    createSingleLineOrder(app, {
      orderId: "ord-unit-5",
      sku: "SKU-LOW",
      quantity: 2,
      unitPriceCents: 500,
    });
    const insufficient = await app.checkout
      .payOrder("ord-unit-5", { idempotencyKey: "unit-low" })
      .then(
        () => null,
        (error: unknown) => error
      );
    expect(insufficient).toMatchObject({ code: "INSUFFICIENT_STOCK", statusCode: 409 });
    expect(gateway.calls).toHaveLength(0);
    expect(app.inventory.getStock("SKU-LOW")).toBe(1);
    expect(app.inventory.listReservations("ord-unit-5")).toHaveLength(0);
    expect(app.checkout.getOrder("ord-unit-5").status).toBe("PENDING");

    createSingleLineOrder(app, {
      orderId: "ord-unit-6",
      sku: "SKU-OK",
      quantity: 1,
      unitPriceCents: 500,
    });
    const mismatch = await app.checkout
      .payOrder("ord-unit-6", { idempotencyKey: "unit-ok", amountCents: 999 })
      .then(
        () => null,
        (error: unknown) => error
      );
    expect(mismatch).toMatchObject({ code: "AMOUNT_MISMATCH", statusCode: 409 });
    expect(gateway.calls).toHaveLength(0);
    expect(app.inventory.getStock("SKU-OK")).toBe(5);

    const missing = await app.checkout
      .payOrder("ord-does-not-exist", { idempotencyKey: "unit-missing" })
      .then(
        () => null,
        (error: unknown) => error
      );
    expect(missing).toMatchObject({ code: "ORDER_NOT_FOUND", statusCode: 404 });
    expect(app.checkout.listPayments()).toHaveLength(0);
  });
});
