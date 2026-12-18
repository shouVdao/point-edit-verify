import { describe, expect, it } from "vitest";
import {
  createScriptedGateway,
  createSingleLineOrder,
  createTestApp,
  seedStock,
} from "../helpers/seed.js";

describe("checkout.retry-deduct-once", () => {
  it("checkout.retry-deduct-once: a new-key retry after a gateway timeout reserves and deducts stock only once", async () => {
    const gateway = createScriptedGateway(["fail", "succeed"]);
    const app = createTestApp({ paymentGateway: gateway });
    seedStock(app, { "SKU-RETRY": 10 });
    createSingleLineOrder(app, {
      orderId: "ord-retry-1",
      sku: "SKU-RETRY",
      quantity: 2,
      unitPriceCents: 1500,
    });

    // First attempt: inventory is reserved, then the gateway times out.
    const firstAttempt = await app.checkout
      .payOrder("ord-retry-1", { idempotencyKey: "attempt-1" })
      .then(
        () => null,
        (error: unknown) => error
      );
    expect(firstAttempt).toMatchObject({ code: "PAYMENT_FAILED", statusCode: 502 });
    expect(gateway.calls).toHaveLength(1);
    expect(app.checkout.getOrder("ord-retry-1").status).toBe("PENDING");
    expect(app.checkout.getPaymentByOrderId("ord-retry-1")).toBeUndefined();

    // The frontend retries automatically with a fresh idempotencyKey.
    const retry = await app.checkout.payOrder("ord-retry-1", {
      idempotencyKey: "attempt-2",
    });
    expect(retry).toMatchObject({
      orderId: "ord-retry-1",
      status: "PAID",
      amountCents: 3000,
      replayed: false,
    });
    expect(retry.remainingStock).toBe(8);
    expect(retry.stockBySku).toEqual({ "SKU-RETRY": 8 });
    expect(gateway.calls).toHaveLength(2);
    expect(gateway.calls.map((call) => call.idempotencyKey)).toEqual(["attempt-1", "attempt-2"]);

    // Observe the stock ledger only through the public HTTP inventory surface.
    const stockResponse = await app.fetch(
      new Request("http://localhost/api/inventory/SKU-RETRY")
    );
    expect(stockResponse.status).toBe(200);
    const stockBody = (await stockResponse.json()) as {
      stock: number;
      reservations: Array<{ orderId: string; sku: string; quantity: number }>;
    };
    expect(stockBody.stock).toBe(8);
    const orderReservations = stockBody.reservations.filter(
      (reservation) => reservation.orderId === "ord-retry-1" && reservation.sku === "SKU-RETRY"
    );
    expect(orderReservations).toHaveLength(1);
    expect(orderReservations[0]?.quantity).toBe(2);

    expect(app.checkout.getOrder("ord-retry-1").status).toBe("PAID");
    const payment = app.checkout.getPaymentByOrderId("ord-retry-1");
    expect(payment?.paymentId).toBe(retry.paymentId);
    expect(app.checkout.listPayments()).toHaveLength(1);
  });
});
