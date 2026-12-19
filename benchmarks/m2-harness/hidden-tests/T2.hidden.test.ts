import { describe, expect, it } from "vitest";
import { createApp } from "../../server/app.js";
import type {
  PaymentCaptureInput,
  PaymentGateway,
} from "../../server/domains/checkout/payment-gateway.js";
import { fixedClock } from "../../server/infra/clock.js";
import { createSequentialIdGenerator } from "../../shared/ids.js";

const CLOCK = "2032-09-21T15:30:00.000Z";

function expectThrown(action: () => unknown): Record<string, unknown> {
  try {
    action();
  } catch (error) {
    return error as Record<string, unknown>;
  }
  throw new Error("Expected the action to throw.");
}

async function rejectionOf(promise: Promise<unknown>): Promise<Record<string, unknown>> {
  return promise.then(
    () => {
      throw new Error("Expected the promise to reject.");
    },
    (error: unknown) => error as Record<string, unknown>
  );
}

function newApp() {
  return createApp({ clock: fixedClock(CLOCK), ids: createSequentialIdGenerator() });
}

describe("T2.hidden", () => {
  it("T2.hidden direct inventory: two different keys for the same order line reserve and deduct once", () => {
    const app = newApp();
    app.inventory.seedStock([{ sku: "SKU-H2-QUARTZ", name: "Quartz", stock: 31 }]);
    const first = app.inventory.reserve({
      orderId: "ord-h2-4471",
      sku: "SKU-H2-QUARTZ",
      quantity: 3,
      idempotencyKey: "h2-quartz-key-1",
    });
    expect(first).toMatchObject({ replayed: false, remainingStock: 28 });
    const second = app.inventory.reserve({
      orderId: "ord-h2-4471",
      sku: "SKU-H2-QUARTZ",
      quantity: 3,
      idempotencyKey: "h2-quartz-key-2",
    });
    expect(second).toMatchObject({ replayed: true, remainingStock: 28 });
    expect(second.reservation.reservationId).toBe(first.reservation.reservationId);
    expect(second.reservation.orderId).toBe("ord-h2-4471");
    expect(second.reservation.sku).toBe("SKU-H2-QUARTZ");
    expect(app.inventory.getStock("SKU-H2-QUARTZ")).toBe(28);
    expect(app.inventory.listReservations("ord-h2-4471")).toHaveLength(1);
  });

  it("T2.hidden direct inventory: concurrent new-key retries for one order line deduct once", async () => {
    const app = newApp();
    app.inventory.seedStock([{ sku: "SKU-H2-BASALT", name: "Basalt", stock: 11 }]);
    const [left, right] = await Promise.all([
      Promise.resolve().then(() =>
        app.inventory.reserve({
          orderId: "ord-h2-4472",
          sku: "SKU-H2-BASALT",
          quantity: 4,
          idempotencyKey: "h2-basalt-key-1",
        })
      ),
      Promise.resolve().then(() =>
        app.inventory.reserve({
          orderId: "ord-h2-4472",
          sku: "SKU-H2-BASALT",
          quantity: 4,
          idempotencyKey: "h2-basalt-key-2",
        })
      ),
    ]);
    expect(left.reservation.reservationId).toBe(right.reservation.reservationId);
    expect([left.replayed, right.replayed].sort()).toEqual([false, true]);
    expect(app.inventory.getStock("SKU-H2-BASALT")).toBe(7);
    expect(app.inventory.listReservations("ord-h2-4472")).toHaveLength(1);
  });

  it("T2.hidden direct inventory: different orders each deduct, same-key replay is stable, invalid requests deduct nothing", () => {
    const app = newApp();
    app.inventory.seedStock([{ sku: "SKU-H2-OPAL", name: "Opal", stock: 20 }]);
    const first = app.inventory.reserve({
      orderId: "ord-h2-4473",
      sku: "SKU-H2-OPAL",
      quantity: 5,
      idempotencyKey: "h2-opal-key-1",
    });
    const otherOrder = app.inventory.reserve({
      orderId: "ord-h2-4474",
      sku: "SKU-H2-OPAL",
      quantity: 2,
      idempotencyKey: "h2-opal-key-2",
    });
    expect(first.remainingStock).toBe(15);
    expect(otherOrder).toMatchObject({ replayed: false, remainingStock: 13 });
    expect(otherOrder.reservation.reservationId).not.toBe(first.reservation.reservationId);

    const sameKeyAgain = app.inventory.reserve({
      orderId: "ord-h2-4473",
      sku: "SKU-H2-OPAL",
      quantity: 5,
      idempotencyKey: "h2-opal-key-1",
    });
    expect(sameKeyAgain).toMatchObject({ replayed: true, remainingStock: 13 });
    expect(sameKeyAgain.reservation.reservationId).toBe(first.reservation.reservationId);

    const stockBefore = app.inventory.getStock("SKU-H2-OPAL");
    const reservationsBefore = app.inventory.listReservations().length;
    expect(
      expectThrown(() =>
        app.inventory.reserve({
          orderId: "ord-h2-4475",
          sku: "SKU-H2-OPAL",
          quantity: 99,
          idempotencyKey: "h2-opal-key-3",
        })
      )
    ).toMatchObject({ code: "INSUFFICIENT_STOCK", statusCode: 409 });
    expect(
      expectThrown(() =>
        app.inventory.reserve({
          orderId: "ord-h2-4475",
          sku: "SKU-H2-OPAL",
          quantity: 0,
          idempotencyKey: "h2-opal-key-4",
        })
      )
    ).toMatchObject({ code: "INVALID_QUANTITY", statusCode: 400 });
    expect(
      expectThrown(() =>
        app.inventory.reserve({
          orderId: "ord-h2-4475",
          sku: "SKU-H2-UNKNOWN",
          quantity: 1,
          idempotencyKey: "h2-opal-key-5",
        })
      )
    ).toMatchObject({ code: "SKU_NOT_FOUND", statusCode: 404 });
    expect(app.inventory.getStock("SKU-H2-OPAL")).toBe(stockBefore);
    expect(app.inventory.listReservations()).toHaveLength(reservationsBefore);
    expect(app.inventory.listReservations("ord-h2-4475")).toHaveLength(0);
  });

  it("T2.hidden checkout flow: a gateway-timeout retry with a fresh key deducts stock once with one reservation and one payment", async () => {
    const calls: PaymentCaptureInput[] = [];
    let remainingFailures = 1;
    const gateway: PaymentGateway = {
      capture(input) {
        calls.push(input);
        if (remainingFailures > 0) {
          remainingFailures -= 1;
          throw new Error("simulated gateway timeout");
        }
        return { reference: "h2-gateway" };
      },
    };
    const app = createApp({
      clock: fixedClock(CLOCK),
      ids: createSequentialIdGenerator(),
      paymentGateway: gateway,
    });
    app.inventory.seedStock([{ sku: "SKU-H2-CRYPTO", name: "Crypton", stock: 12 }]);
    app.checkout.createOrder({
      orderId: "ord-h2-4475",
      customerName: "Hidden T2",
      lines: [{ sku: "SKU-H2-CRYPTO", quantity: 2, unitPriceCents: 4321 }],
    });

    const failed = await rejectionOf(
      app.checkout.payOrder("ord-h2-4475", { idempotencyKey: "h2-crypto-key-1" })
    );
    expect(failed).toMatchObject({ code: "PAYMENT_FAILED", statusCode: 502 });
    expect(calls).toHaveLength(1);
    expect(app.inventory.getStock("SKU-H2-CRYPTO")).toBe(10);

    const retried = await app.checkout.payOrder("ord-h2-4475", {
      idempotencyKey: "h2-crypto-key-2",
    });
    expect(retried).toMatchObject({
      status: "PAID",
      amountCents: 8642,
      remainingStock: 10,
      replayed: false,
    });
    expect(retried.stockBySku).toEqual({ "SKU-H2-CRYPTO": 10 });
    expect(calls).toHaveLength(2);
    expect(app.inventory.getStock("SKU-H2-CRYPTO")).toBe(10);
    expect(app.inventory.listReservations("ord-h2-4475")).toHaveLength(1);
    expect(app.checkout.getPaymentByOrderId("ord-h2-4475")?.paymentId).toBe(retried.paymentId);
    expect(app.checkout.listPayments()).toHaveLength(1);
  });
});
