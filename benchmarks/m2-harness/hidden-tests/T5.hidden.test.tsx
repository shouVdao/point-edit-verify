import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { CheckoutActionBar } from "../../src/features/checkout/components/CheckoutActionBar.js";
import { createApp } from "../../server/app.js";
import type {
  PaymentCaptureInput,
  PaymentGateway,
} from "../../server/domains/checkout/payment-gateway.js";
import { fixedClock } from "../../server/infra/clock.js";
import { createSequentialIdGenerator } from "../../shared/ids.js";

const CLOCK = "2034-02-14T08:09:10.000Z";

function newApp(paymentGateway?: PaymentGateway) {
  return createApp({
    clock: fixedClock(CLOCK),
    ids: createSequentialIdGenerator(),
    ...(paymentGateway ? { paymentGateway } : {}),
  });
}

function createDeferredGateway(): {
  gateway: PaymentGateway;
  calls: PaymentCaptureInput[];
  flush: () => void;
} {
  const calls: PaymentCaptureInput[] = [];
  const releases: Array<() => void> = [];
  const gateway: PaymentGateway = {
    capture(input) {
      calls.push(input);
      return new Promise((resolve) => {
        releases.push(() => resolve({ reference: `h5-deferred-${calls.length}` }));
      });
    },
  };
  return {
    gateway,
    calls,
    flush: () => {
      while (releases.length > 0) {
        releases.shift()?.();
      }
    },
  };
}

function createCountingGateway(): { gateway: PaymentGateway; calls: PaymentCaptureInput[] } {
  const calls: PaymentCaptureInput[] = [];
  return {
    calls,
    gateway: {
      async capture(input) {
        calls.push(input);
        return { reference: `h5-count-${calls.length}` };
      },
    },
  };
}

function hasDisabledAttribute(attrs: string): boolean {
  return /\sdisabled(?:="")?(?=[\s>])/.test(attrs);
}

function primaryButton(html: string): { attrs: string; text: string } {
  const buttons = [...html.matchAll(/<button\b([^>]*)>([\s\S]*?)<\/button>/g)].map((match) => ({
    attrs: match[1] ?? "",
    text: (match[2] ?? "").replace(/<[^>]*>/g, "").replace(/\s+/g, " ").trim(),
  }));
  const primary = buttons.find((button) => button.text === "Place order");
  if (!primary) {
    throw new Error("Place order button not found");
  }
  return primary;
}

describe("T5.hidden", () => {
  it("T5.hidden concurrent requests for one order with different keys capture once, deduct stock once and record one payment", async () => {
    const deferred = createDeferredGateway();
    const app = newApp(deferred.gateway);
    app.inventory.seedStock([{ sku: "SKU-H5-ION", name: "Ion", stock: 17 }]);
    app.checkout.createOrder({
      orderId: "ord-h5-6101",
      customerName: "Hidden T5",
      lines: [{ sku: "SKU-H5-ION", quantity: 3, unitPriceCents: 1777 }],
    });
    const first = app.checkout.payOrder("ord-h5-6101", { idempotencyKey: "h5-ion-key-a" });
    const second = app.checkout.payOrder("ord-h5-6101", { idempotencyKey: "h5-ion-key-b" });
    await Promise.resolve();
    await Promise.resolve();
    expect(deferred.calls, "only one capture is in flight for the order").toHaveLength(1);
    deferred.flush();
    const [left, right] = await Promise.all([first, second]);
    expect(left.paymentId).toBe(right.paymentId);
    expect([left.replayed, right.replayed].sort()).toEqual([false, true]);
    expect(deferred.calls).toHaveLength(1);
    expect(app.inventory.getStock("SKU-H5-ION")).toBe(14);
    expect(app.inventory.listReservations("ord-h5-6101")).toHaveLength(1);
    expect(app.checkout.listPayments().filter((payment) => payment.orderId === "ord-h5-6101")).toHaveLength(1);
    expect(app.checkout.getPaymentByOrderId("ord-h5-6101")?.paymentId).toBe(left.paymentId);
    expect(app.checkout.getOrder("ord-h5-6101").status).toBe("PAID");
    expect(left).toMatchObject({ amountCents: 5331, remainingStock: 14, stockBySku: { "SKU-H5-ION": 14 } });
  });

  it("T5.hidden concurrent same-key retries share one capture and one payment", async () => {
    const deferred = createDeferredGateway();
    const app = newApp(deferred.gateway);
    app.inventory.seedStock([{ sku: "SKU-H5-SPARK", name: "Spark", stock: 8 }]);
    app.checkout.createOrder({
      orderId: "ord-h5-6102",
      customerName: "Hidden T5 Same Key",
      lines: [{ sku: "SKU-H5-SPARK", quantity: 2, unitPriceCents: 2100 }],
    });
    const first = app.checkout.payOrder("ord-h5-6102", { idempotencyKey: "h5-spark-key" });
    const second = app.checkout.payOrder("ord-h5-6102", { idempotencyKey: "h5-spark-key" });
    await Promise.resolve();
    await Promise.resolve();
    expect(deferred.calls).toHaveLength(1);
    deferred.flush();
    const [left, right] = await Promise.all([first, second]);
    expect(left.paymentId).toBe(right.paymentId);
    expect([left.replayed, right.replayed].sort()).toEqual([false, true]);
    expect(deferred.calls).toHaveLength(1);
    expect(app.inventory.getStock("SKU-H5-SPARK")).toBe(6);
    expect(app.checkout.listPayments().filter((payment) => payment.orderId === "ord-h5-6102")).toHaveLength(1);
  });

  it("T5.hidden serial retries with new keys replay the single successful payment without capturing again", async () => {
    const counting = createCountingGateway();
    const app = newApp(counting.gateway);
    app.inventory.seedStock([{ sku: "SKU-H5-ECHO", name: "Echo", stock: 9 }]);
    app.checkout.createOrder({
      orderId: "ord-h5-6103",
      customerName: "Hidden T5 Serial",
      lines: [{ sku: "SKU-H5-ECHO", quantity: 1, unitPriceCents: 5000 }],
    });
    const first = await app.checkout.payOrder("ord-h5-6103", { idempotencyKey: "h5-echo-key-1" });
    expect(first).toMatchObject({ status: "PAID", amountCents: 5000, remainingStock: 8, replayed: false });
    expect(counting.calls).toHaveLength(1);

    const second = await app.checkout.payOrder("ord-h5-6103", { idempotencyKey: "h5-echo-key-2" });
    expect(second).toMatchObject({ paymentId: first.paymentId, replayed: true, remainingStock: 8 });
    expect(counting.calls, "a new-key retry does not call the gateway again").toHaveLength(1);
    const third = await app.checkout.payOrder("ord-h5-6103", { idempotencyKey: "h5-echo-key-3" });
    expect(third).toMatchObject({ paymentId: first.paymentId, replayed: true, remainingStock: 8 });
    expect(counting.calls).toHaveLength(1);
    expect(app.inventory.getStock("SKU-H5-ECHO")).toBe(8);
    expect(app.checkout.listPayments()).toHaveLength(1);
    expect(app.checkout.getPaymentByOrderId("ord-h5-6103")?.paymentId).toBe(first.paymentId);
  });

  it("T5.hidden different orders using the same SKU are paid and deducted independently", async () => {
    const counting = createCountingGateway();
    const app = newApp(counting.gateway);
    app.inventory.seedStock([{ sku: "SKU-H5-BLOOM", name: "Bloom", stock: 9 }]);
    app.checkout.createOrder({
      orderId: "ord-h5-6104",
      customerName: "Hidden T5 Alpha",
      lines: [{ sku: "SKU-H5-BLOOM", quantity: 2, unitPriceCents: 1500 }],
    });
    app.checkout.createOrder({
      orderId: "ord-h5-6105",
      customerName: "Hidden T5 Beta",
      lines: [{ sku: "SKU-H5-BLOOM", quantity: 1, unitPriceCents: 1500 }],
    });
    const alpha = await app.checkout.payOrder("ord-h5-6104", { idempotencyKey: "h5-bloom-key-a" });
    const beta = await app.checkout.payOrder("ord-h5-6105", { idempotencyKey: "h5-bloom-key-b" });
    expect(alpha).toMatchObject({ status: "PAID", remainingStock: 7, replayed: false });
    expect(beta).toMatchObject({ status: "PAID", remainingStock: 6, replayed: false });
    expect(beta.paymentId).not.toBe(alpha.paymentId);
    expect(counting.calls).toHaveLength(2);
    expect(app.inventory.getStock("SKU-H5-BLOOM")).toBe(6);
    expect(app.checkout.listPayments()).toHaveLength(2);
  });

  it("T5.hidden the primary Place order button is disabled while a payment is pending", () => {
    const idle = renderToStaticMarkup(<CheckoutActionBar />);
    expect(hasDisabledAttribute(primaryButton(idle).attrs), "idle button is enabled").toBe(false);
    const submitting = renderToStaticMarkup(<CheckoutActionBar isSubmitting />);
    expect(
      hasDisabledAttribute(primaryButton(submitting).attrs),
      "isSubmitting disables Place order"
    ).toBe(true);
    const pending = renderToStaticMarkup(<CheckoutActionBar pending />);
    expect(
      hasDisabledAttribute(primaryButton(pending).attrs),
      "pending disables Place order"
    ).toBe(true);
  });
});
