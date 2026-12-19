import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { CheckoutActionBar } from "../../src/features/checkout/components/CheckoutActionBar.js";
import { CheckoutPage } from "../../src/features/checkout/pages/CheckoutPage.js";
import type { Order } from "../../shared/domain-types.js";

interface ParsedButton {
  attrs: string;
  classes: string[];
  text: string;
}

function parseButtons(html: string): ParsedButton[] {
  return [...html.matchAll(/<button\b([^>]*)>([\s\S]*?)<\/button>/g)].map((match) => {
    const attrs = match[1] ?? "";
    const classMatch = /class="([^"]*)"/.exec(attrs);
    const text = (match[2] ?? "")
      .replace(/<[^>]*>/g, "")
      .replace(/\s+/g, " ")
      .trim();
    return { attrs, classes: (classMatch?.[1] ?? "").split(/\s+/).filter(Boolean), text };
  });
}

function hasDisabledAttribute(attrs: string): boolean {
  return /\sdisabled(?:="")?(?=[\s>])/.test(attrs);
}

function primaryButtons(html: string): ParsedButton[] {
  return parseButtons(html).filter((button) => button.text === "Place order");
}

describe("T1.hidden", () => {
  it("T1.hidden primary Place order button uses px-8 without px-4 and the secondary button keeps px-4", () => {
    const html = renderToStaticMarkup(<CheckoutActionBar />);
    const buttons = parseButtons(html);
    const primaries = buttons.filter((button) => button.text === "Place order");
    expect(primaries, "exactly one primary Place order button").toHaveLength(1);
    const primary = primaries[0]!;
    expect(primary.classes).toContain("px-8");
    expect(primary.classes).not.toContain("px-4");
    // Only the horizontal padding token changes: size, colour, shape and text stay.
    for (const token of [
      "py-2",
      "rounded-md",
      "bg-indigo-600",
      "text-sm",
      "font-semibold",
      "text-white",
    ]) {
      expect(primary.classes, `primary keeps class ${token}`).toContain(token);
    }
    const secondary = buttons.find((button) => button.text === "Cancel");
    expect(secondary, "secondary action still exists").toBeDefined();
    expect(secondary!.classes).toContain("px-4");
    expect(secondary!.classes).not.toContain("px-8");
    expect(hasDisabledAttribute(primary.attrs)).toBe(false);
  });

  it("T1.hidden the page context and the pending state keep working with the new padding", () => {
    const order: Order = {
      orderId: "ord-h1-7001",
      customerName: "Hidden T1",
      lines: [{ sku: "SKU-H1-LANTERN", quantity: 2, unitPriceCents: 1234 }],
      amountCents: 2468,
      status: "PENDING",
      createdAt: "2034-06-01T00:00:00.000Z",
    };
    const pageHtml = renderToStaticMarkup(<CheckoutPage initialOrders={[order]} />);
    const pagePrimary = primaryButtons(pageHtml);
    expect(pagePrimary).toHaveLength(1);
    expect(pagePrimary[0]!.classes).toContain("px-8");
    expect(pagePrimary[0]!.classes).not.toContain("px-4");
    expect(pageHtml).toContain("ord-h1-7001");
    expect(pageHtml).toContain("SKU-H1-LANTERN");

    const pendingHtml = renderToStaticMarkup(<CheckoutActionBar isSubmitting />);
    const pendingPrimary = primaryButtons(pendingHtml);
    expect(pendingPrimary).toHaveLength(1);
    expect(pendingPrimary[0]!.classes).toContain("px-8");
    expect(pendingPrimary[0]!.classes).not.toContain("px-4");
    expect(
      hasDisabledAttribute(pendingPrimary[0]!.attrs),
      "the pending primary button remains disabled"
    ).toBe(true);
  });
});
