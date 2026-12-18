import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { App } from "../../src/App.js";
import { RefundActionBar } from "../../src/features/refund/components/RefundActionBar.js";
import { RefundPage } from "../../src/features/refund/pages/RefundPage.js";
import type { Order, RefundRecord } from "../../shared/domain-types.js";

const order: Order = {
  orderId: "ord-ui-ref-1",
  customerName: "Grace Hopper",
  lines: [{ sku: "SKU-GADGET", quantity: 1, unitPriceCents: 2500 }],
  amountCents: 2500,
  status: "PAID",
  createdAt: "2027-03-14T09:00:00.000Z",
};

const pendingRefund: RefundRecord = {
  refundId: "rf-ui-1",
  orderId: "ord-ui-ref-1",
  paymentId: "pay-ui-ref-1",
  amountCents: 2500,
  reason: "Damaged item",
  status: "PENDING",
  requestedAt: "2027-03-15T10:00:00.000Z",
};

const completedRefund: RefundRecord = {
  ...pendingRefund,
  refundId: "rf-ui-2",
  status: "COMPLETED",
  completedAt: "2027-03-15T11:00:00.000Z",
};

function isDisabledButton(html: string, testId: string): boolean {
  const tag = html.match(new RegExp(`<button[^>]*data-testid="${testId}"[^>]*>`))?.[0] ?? "";
  return /\sdisabled(?:="")?(?=[\s>])/.test(tag);
}

describe("refund UI smoke", () => {
  it("renders the refund page with the refund summary and the Complete refund action", () => {
    const html = renderToStaticMarkup(
      <RefundPage
        initialRefunds={[pendingRefund, completedRefund]}
        initialRefundId="rf-ui-1"
        initialOrder={order}
      />
    );
    expect(html).toContain('data-testid="refund-page"');
    expect(html).toContain('data-testid="refund-order-summary"');
    expect(html).toContain("rf-ui-1");
    expect(html).toContain("Damaged item");
    expect(html).toContain("Grace Hopper");
    expect(html).toContain("Complete refund");
    expect(html).toContain("$25.00");
    expect(isDisabledButton(html, "complete-refund-button")).toBe(false);
  });

  it("renders a disabled completion action for a refund that is not pending", () => {
    const html = renderToStaticMarkup(<RefundActionBar refund={completedRefund} />);
    expect(html).toContain("Complete refund");
    expect(isDisabledButton(html, "complete-refund-button")).toBe(true);

    const pendingHtml = renderToStaticMarkup(<RefundActionBar refund={pendingRefund} />);
    expect(isDisabledButton(pendingHtml, "complete-refund-button")).toBe(false);
  });

  it("renders the refund route through the app shell without a browser window", () => {
    const html = renderToStaticMarkup(<App pathname="/refunds" />);
    expect(html).toContain("Northwind Commerce");
    expect(html).toContain('href="/refunds"');
    expect(html).toContain("Refund queue");
  });
});
