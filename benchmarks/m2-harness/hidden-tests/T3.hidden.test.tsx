import { readFileSync } from "node:fs";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { PaymentReceipt } from "../../src/features/checkout/components/PaymentReceipt.js";
import { CheckoutPage } from "../../src/features/checkout/pages/CheckoutPage.js";
import { createApp, createHttpServer } from "../../server/app.js";
import type { PaymentGateway } from "../../server/domains/checkout/payment-gateway.js";
import { fixedClock } from "../../server/infra/clock.js";
import type { Order, PayOrderResponse } from "../../shared/domain-types.js";
import { createSequentialIdGenerator } from "../../shared/ids.js";

const ISO = "2033-11-05T06:07:08.000Z";

function newApp(overrides: { paymentGateway?: PaymentGateway } = {}) {
  return createApp({
    clock: fixedClock(ISO),
    ids: createSequentialIdGenerator(),
    ...overrides,
  });
}

function paidAtOf(html: string): string | null {
  const match = /<([a-z]+)[^>]*data-testid="paid-at"[^>]*>([\s\S]*?)<\/\1>/i.exec(html);
  return match ? (match[2] ?? "").replace(/<[^>]*>/g, "").trim() : null;
}

function resolveRef(doc: Record<string, any>, schema: Record<string, any>): Record<string, any> {
  let current = schema;
  for (let hops = 0; current && typeof current.$ref === "string"; hops += 1) {
    if (hops > 20) {
      throw new Error("$ref cycle");
    }
    const parts = current.$ref.replace(/^#\//, "").split("/");
    let node: Record<string, any> = doc;
    for (const part of parts) {
      node = node?.[part] as Record<string, any>;
    }
    if (!node) {
      throw new Error(`unresolved $ref ${current.$ref}`);
    }
    current = node;
  }
  return current;
}

async function rejectionOf(promise: Promise<unknown>): Promise<Record<string, unknown>> {
  return promise.then(
    () => {
      throw new Error("Expected the promise to reject.");
    },
    (error: unknown) => error as Record<string, unknown>
  );
}

describe("T3.hidden", () => {
  it("[L1] shared PayOrderResponse declares paidAt as an optional string", () => {
    const source = readFileSync(new URL("../../shared/domain-types.ts", import.meta.url), "utf8");
    const match = /export interface PayOrderResponse\s*\{([\s\S]*?)\n\}/.exec(source);
    expect(match, "PayOrderResponse interface exists").not.toBeNull();
    const body = match?.[1] ?? "";
    expect(body, "paidAt is optional on PayOrderResponse").toMatch(/paidAt\s*\?\s*:\s*string\b/);
    for (const field of ["paymentId", "orderId", "status", "amountCents", "remainingStock", "stockBySku", "replayed"]) {
      expect(body, `existing field ${field} remains`).toMatch(new RegExp(`${field}\\s*:`));
    }
  });

  it("[L2] checkout service sets paidAt from the injected clock on success and leaves failures, unpaid orders and replays consistent", async () => {
    const app = newApp();
    app.inventory.seedStock([{ sku: "SKU-H3-NOVA", name: "Nova", stock: 15 }]);
    app.checkout.createOrder({
      orderId: "ord-h3-901",
      customerName: "Hidden T3",
      lines: [{ sku: "SKU-H3-NOVA", quantity: 2, unitPriceCents: 3456 }],
    });
    const first = await app.checkout.payOrder("ord-h3-901", { idempotencyKey: "h3-key-1" });
    expect(first).toMatchObject({ status: "PAID", amountCents: 6912 });
    expect((first as unknown as Record<string, unknown>).paidAt).toBe(ISO);
    expect(app.checkout.getPaymentByOrderId("ord-h3-901")?.createdAt).toBe(ISO);

    const replay = await app.checkout.payOrder("ord-h3-901", { idempotencyKey: "h3-key-2" });
    expect(replay.paymentId).toBe(first.paymentId);
    expect(replay.replayed).toBe(true);
    expect((replay as unknown as Record<string, unknown>).paidAt).toBe(ISO);

    const failingGateway: PaymentGateway = {
      capture() {
        throw new Error("declined");
      },
    };
    const failingApp = newApp({ paymentGateway: failingGateway });
    failingApp.inventory.seedStock([
      { sku: "SKU-H3-FAIL", name: "Fail", stock: 5 },
      { sku: "SKU-H3-EMPTY", name: "Empty", stock: 0 },
    ]);
    failingApp.checkout.createOrder({
      orderId: "ord-h3-902",
      customerName: "Hidden T3 Fail",
      lines: [{ sku: "SKU-H3-FAIL", quantity: 1, unitPriceCents: 1000 }],
    });
    const failed = await rejectionOf(
      failingApp.checkout.payOrder("ord-h3-902", { idempotencyKey: "h3-fail-key" })
    );
    expect(failed).toMatchObject({ code: "PAYMENT_FAILED", statusCode: 502 });
    expect(failingApp.checkout.getPaymentByOrderId("ord-h3-902")).toBeUndefined();
    expect(failingApp.checkout.listPayments()).toHaveLength(0);
    expect(failingApp.checkout.getOrder("ord-h3-902").status).toBe("PENDING");
    const failedOrderBody = await (
      await failingApp.fetch(new Request("http://localhost/api/orders/ord-h3-902"))
    ).text();
    expect(failedOrderBody).not.toContain("paidAt");

    failingApp.checkout.createOrder({
      orderId: "ord-h3-903",
      customerName: "Hidden T3 Empty",
      lines: [{ sku: "SKU-H3-EMPTY", quantity: 1, unitPriceCents: 1000 }],
    });
    const insufficient = await rejectionOf(
      failingApp.checkout.payOrder("ord-h3-903", { idempotencyKey: "h3-empty-key" })
    );
    expect(insufficient).toMatchObject({ code: "INSUFFICIENT_STOCK", statusCode: 409 });
    expect(failingApp.checkout.getPaymentByOrderId("ord-h3-903")).toBeUndefined();
    expect(failingApp.checkout.getOrder("ord-h3-903").status).toBe("PENDING");
  });

  it("[L3] POST /api/orders/{orderId}/pay round-trip emits optional paidAt and replay preserves it", async () => {
    const { app, server } = createHttpServer({
      clock: fixedClock(ISO),
      ids: createSequentialIdGenerator(),
    });
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", () => resolve());
    });
    try {
      const address = server.address();
      if (address === null || typeof address === "string") {
        throw new Error("Expected a TCP address.");
      }
      const baseUrl = `http://127.0.0.1:${address.port}`;
      app.inventory.seedStock([{ sku: "SKU-H3-HTTP", name: "Http", stock: 7 }]);
      app.checkout.createOrder({
        orderId: "ord-h3-904",
        customerName: "Hidden T3 Http",
        lines: [{ sku: "SKU-H3-HTTP", quantity: 2, unitPriceCents: 1234 }],
      });
      const payResponse = await fetch(`${baseUrl}/api/orders/ord-h3-904/pay`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ idempotencyKey: "h3-http-key-1", amountCents: 2468 }),
      });
      expect(payResponse.status).toBe(200);
      const body = (await payResponse.json()) as Record<string, any>;
      expect(body.paidAt).toBe(ISO);
      expect(body).toMatchObject({
        orderId: "ord-h3-904",
        status: "PAID",
        amountCents: 2468,
        remainingStock: 5,
        stockBySku: { "SKU-H3-HTTP": 5 },
        replayed: false,
      });
      expect(typeof body.paymentId).toBe("string");

      const replayResponse = await fetch(`${baseUrl}/api/orders/ord-h3-904/pay`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ idempotencyKey: "h3-http-key-2" }),
      });
      expect(replayResponse.status).toBe(200);
      const replayBody = (await replayResponse.json()) as Record<string, any>;
      expect(replayBody).toMatchObject({
        paymentId: body.paymentId,
        status: "PAID",
        replayed: true,
      });
      expect(replayBody.paidAt).toBe(ISO);

      const missingResponse = await fetch(`${baseUrl}/api/orders/ord-h3-missing/pay`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ idempotencyKey: "h3-http-key-3" }),
      });
      expect(missingResponse.status).toBe(404);
      const missingBody = (await missingResponse.json()) as Record<string, any>;
      expect(missingBody.code).toBe("ORDER_NOT_FOUND");
      expect(missingBody.paidAt).toBeUndefined();
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    }
  });

  it("[L4] checkout OpenAPI adds optional paidAt without removing or tightening existing requirements", () => {
    const doc = JSON.parse(
      readFileSync(new URL("../../contracts/checkout.openapi.json", import.meta.url), "utf8")
    ) as Record<string, any>;
    const pay = doc.paths?.["/api/orders/{orderId}/pay"]?.post as Record<string, any> | undefined;
    expect(pay, "pay operation exists").toBeDefined();
    for (const code of ["200", "400", "404", "409", "502"]) {
      expect(pay!.responses?.[code], `response ${code} preserved`).toBeDefined();
    }
    const okSchemaRef = pay!.responses["200"]?.content?.["application/json"]?.schema;
    expect(okSchemaRef, "200 JSON schema exists").toBeDefined();
    const okSchema = resolveRef(doc, okSchemaRef);
    expect(okSchema.type).toBe("object");
    expect(okSchema.properties, "200 schema has properties").toBeDefined();
    const paidAt = okSchema.properties.paidAt as Record<string, any> | undefined;
    expect(paidAt, "paidAt property added to the pay 200 schema").toBeDefined();
    expect(paidAt!.type).toBe("string");
    expect(paidAt!.format).toBe("date-time");
    expect(okSchema.required, "paidAt is not required").not.toContain("paidAt");
    for (const field of [
      "paymentId",
      "orderId",
      "status",
      "amountCents",
      "remainingStock",
      "stockBySku",
      "replayed",
    ]) {
      expect(okSchema.required, `existing required field ${field} preserved`).toContain(field);
      expect(okSchema.properties[field], `existing property ${field} preserved`).toBeDefined();
    }
    expect(okSchema.properties.status.enum).toEqual(["PAID"]);
    expect(okSchema.properties.amountCents.type).toBe("integer");
    expect(okSchema.properties.remainingStock.type).toBe("integer");
    expect(okSchema.properties.replayed.type).toBe("boolean");
    expect(okSchema.properties.stockBySku.type).toBe("object");
    const requestBody = pay!.requestBody?.content?.["application/json"]?.schema;
    const requestSchema = resolveRef(doc, requestBody);
    expect(requestSchema.required).toContain("idempotencyKey");
  });

  it("[L5] PaymentReceipt shows paid-at only when the payment carries paidAt", () => {
    const order: Order = {
      orderId: "ord-h3-ui",
      customerName: "Hidden T3 UI",
      lines: [{ sku: "SKU-H3-LANTERN", quantity: 1, unitPriceCents: 2468 }],
      amountCents: 2468,
      status: "PAID",
      createdAt: ISO,
    };
    const basePayment = {
      paymentId: "pay-h3-ui",
      orderId: "ord-h3-ui",
      status: "PAID",
      amountCents: 2468,
      remainingStock: 9,
      stockBySku: { "SKU-H3-LANTERN": 9 },
      replayed: false,
    } as unknown as PayOrderResponse;
    const withPaidAt = { ...basePayment, paidAt: ISO } as unknown as PayOrderResponse;

    const directPositive = renderToStaticMarkup(<PaymentReceipt payment={withPaidAt} />);
    expect(directPositive).toContain('data-testid="paid-at"');
    expect(paidAtOf(directPositive)).toContain(ISO);
    const pagePositive = renderToStaticMarkup(
      <CheckoutPage initialOrders={[order]} initialPayment={withPaidAt} />
    );
    expect(pagePositive).toContain('data-testid="paid-at"');
    expect(paidAtOf(pagePositive)).toContain(ISO);

    const directNegative = renderToStaticMarkup(<PaymentReceipt payment={basePayment} />);
    expect(directNegative).not.toContain('data-testid="paid-at"');
    expect(paidAtOf(directNegative)).toBeNull();
    const pageNegative = renderToStaticMarkup(
      <CheckoutPage initialOrders={[order]} initialPayment={basePayment} />
    );
    expect(pageNegative).not.toContain('data-testid="paid-at"');
    expect(paidAtOf(pageNegative)).toBeNull();
  });
});
