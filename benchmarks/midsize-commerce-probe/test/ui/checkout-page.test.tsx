import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { App } from "../../src/App.js";
import { CheckoutActionBar } from "../../src/features/checkout/components/CheckoutActionBar.js";
import { PaymentReceipt } from "../../src/features/checkout/components/PaymentReceipt.js";
import { CheckoutPage } from "../../src/features/checkout/pages/CheckoutPage.js";
import type { Order, PayOrderResponse } from "../../shared/domain-types.js";

const order: Order = {
  orderId: "ord-ui-1",
  customerName: "Ada Lovelace",
  lines: [{ sku: "SKU-WIDGET", quantity: 2, unitPriceCents: 4999 }],
  amountCents: 9998,
  status: "PENDING",
  createdAt: "2027-03-15T12:00:00.000Z",
};

const payment: PayOrderResponse = {
  paymentId: "pay-ui-1",
  orderId: "ord-ui-1",
  status: "PAID",
  amountCents: 9998,
  remainingStock: 22,
  stockBySku: { "SKU-WIDGET": 22 },
  replayed: false,
};

describe("checkout UI smoke", () => {
  it("renders the checkout page with the order summary and the primary Place order action", () => {
    const html = renderToStaticMarkup(<CheckoutPage initialOrders={[order]} />);
    expect(html).toContain('data-testid="checkout-page"');
    expect(html).toContain('data-testid="order-summary"');
    expect(html).toContain("ord-ui-1");
    expect(html).toContain("Ada Lovelace");
    expect(html).toContain("SKU-WIDGET");
    expect(html).toContain("$99.98");
    expect(html).toContain("Place order");
  });

  it("renders the primary Place order action through the app shell for /checkout", () => {
    const html = renderToStaticMarkup(<App pathname="/checkout" />);
    expect(html).toContain("Northwind Commerce");
    expect(html).toContain('href="/checkout"');
    expect(html).toContain("Review and pay");
    expect(html).toContain("Place order");
  });

  it("keeps the primary action label while submitting", () => {
    const idle = renderToStaticMarkup(<CheckoutActionBar />);
    expect(idle).toContain("Place order");
    const submitting = renderToStaticMarkup(<CheckoutActionBar isSubmitting />);
    expect(submitting).toContain("Place order");
    const pendingAlias = renderToStaticMarkup(<CheckoutActionBar pending />);
    expect(pendingAlias).toContain("Place order");
  });

  it("renders a payment receipt without paid-at when the payment result has no paidAt", () => {
    const html = renderToStaticMarkup(<PaymentReceipt payment={payment} />);
    expect(html).toContain('data-testid="payment-receipt"');
    expect(html).toContain("pay-ui-1");
    expect(html).toContain("$99.98");
    expect(html).not.toContain('data-testid="paid-at"');

    // A receipt without payment data still renders its shell, with no paid-at node.
    const empty = renderToStaticMarkup(<PaymentReceipt />);
    expect(empty).toContain('data-testid="payment-receipt"');
    expect(empty).not.toContain('data-testid="paid-at"');
  });
});
