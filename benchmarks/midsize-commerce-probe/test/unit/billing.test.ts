import { describe, expect, it } from "vitest";
import { captureError, createTestApp, TEST_CLOCK_INSTANT } from "../helpers/seed.js";

describe("billing service", () => {
  it("issues an invoice with line-level fees and totals for the order", () => {
    const app = createTestApp();
    app.checkout.createOrder({
      orderId: "ord-bill-1",
      customerName: "Billing Customer",
      lines: [{ sku: "SKU-BILL", quantity: 1, unitPriceCents: 1000 }],
    });
    const result = app.billing.issueInvoice("ord-bill-1");
    expect(result.replayed).toBe(false);
    expect(result.invoice).toMatchObject({
      orderId: "ord-bill-1",
      customerName: "Billing Customer",
      currency: "USD",
      subtotalCents: 1000,
      feeCents: 75,
      totalCents: 1075,
      status: "ISSUED",
      issuedAt: TEST_CLOCK_INSTANT,
    });
    expect(result.invoice.lines).toEqual([
      {
        sku: "SKU-BILL",
        description: "SKU-BILL x 1",
        quantity: 1,
        unitPriceCents: 1000,
        amountCents: 1000,
        feeRateBps: 750,
        feeCents: 75,
      },
    ]);
  });

  it("issues at most one invoice per order and replays the existing one", () => {
    const app = createTestApp();
    app.checkout.createOrder({
      orderId: "ord-bill-2",
      customerName: "Once Only",
      lines: [
        { sku: "SKU-BILL", quantity: 2, unitPriceCents: 500 },
        { sku: "SKU-BILL-2", quantity: 1, unitPriceCents: 400 },
      ],
    });
    const first = app.billing.issueInvoice("ord-bill-2");
    const second = app.billing.issueInvoice("ord-bill-2");
    expect(second.replayed).toBe(true);
    expect(second.invoice.invoiceId).toBe(first.invoice.invoiceId);
    expect(app.billing.listInvoices()).toHaveLength(1);
    expect(app.billing.getInvoice(first.invoice.invoiceId)).toEqual(first.invoice);
  });

  it("rejects unknown orders and unknown invoices", () => {
    const app = createTestApp();
    expect(captureError(() => app.billing.issueInvoice("ord-missing"))).toMatchObject({
      code: "ORDER_NOT_FOUND",
      statusCode: 404,
    });
    expect(captureError(() => app.billing.getInvoice("inv-missing"))).toMatchObject({
      code: "INVOICE_NOT_FOUND",
      statusCode: 404,
    });
    expect(captureError(() => app.billing.issueInvoice(" "))).toMatchObject({
      code: "INVALID_REQUEST",
      statusCode: 400,
    });
    expect(app.billing.listInvoices()).toHaveLength(0);
  });
});
