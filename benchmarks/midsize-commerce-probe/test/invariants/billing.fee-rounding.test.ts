import { describe, expect, it } from "vitest";
import {
  priceInvoiceLines,
  roundHalfUp,
} from "../../server/domains/billing/pricing.js";
import { createTestApp } from "../helpers/seed.js";

describe("billing.fee-rounding", () => {
  it("billing.fee-rounding: rounds each invoice line's fee half-up before summing line fees", () => {
    // 750 bps = 7.50%. 100 cents -> 7.5 -> 8 (half-up); 99 -> 7.425 -> 7; 101 -> 7.575 -> 8.
    expect(roundHalfUp(100, 750)).toBe(8);
    expect(roundHalfUp(99, 750)).toBe(7);
    expect(roundHalfUp(101, 750)).toBe(8);
    expect(roundHalfUp(0, 750)).toBe(0);

    const app = createTestApp();
    const order = app.checkout.createOrder({
      orderId: "ord-round-1",
      customerName: "Rounding Check",
      lines: [
        { sku: "SKU-R1", quantity: 1, unitPriceCents: 101 },
        { sku: "SKU-R2", quantity: 1, unitPriceCents: 101 },
        { sku: "SKU-R3", quantity: 1, unitPriceCents: 100 },
      ],
    });
    const { invoice } = app.billing.issueInvoice(order.orderId);

    // Per-line half-up: 7.575 -> 8, 7.575 -> 8, 7.5 -> 8.
    expect(invoice.lines.map((line) => line.feeCents)).toEqual([8, 8, 8]);
    expect(invoice.subtotalCents).toBe(302);
    // Sum of rounded line fees = 24. Rounding the aggregated base would give
    // roundHalfUp(302, 750) = 23, which is the regression this invariant rejects.
    expect(invoice.feeCents).toBe(24);
    expect(invoice.totalCents).toBe(326);
    expect(invoice.feeCents).not.toBe(roundHalfUp(invoice.subtotalCents, 750));

    const direct = priceInvoiceLines(
      [
        { sku: "SKU-R1", description: "first", quantity: 1, unitPriceCents: 101 },
        { sku: "SKU-R2", description: "second", quantity: 1, unitPriceCents: 101 },
      ],
      750
    );
    expect(direct.lines.map((line) => line.feeCents)).toEqual([8, 8]);
    expect(direct.feeCents).toBe(16);
    expect(direct.subtotalCents).toBe(202);
    expect(direct.totalCents).toBe(218);
    expect(direct.feeCents).not.toBe(roundHalfUp(direct.subtotalCents, 750));
  });
});
