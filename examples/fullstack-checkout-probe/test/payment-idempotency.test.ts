import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import type http from "node:http";
import { CheckoutService } from "../server/checkout-service.js";
import { createCheckoutHttpServer } from "../server/http-handler.js";
import type { PayOrderResponse } from "../server/models.js";

const servers: http.Server[] = [];

afterEach(async () => {
  while (servers.length > 0) {
    const server = servers.pop()!;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

describe("Checkout HTTP API & Inventory Idempotency", () => {
  it("payment.idempotency.deduct-once: deducts inventory exactly once across duplicate clicks and second-key retries", async () => {
    const service = new CheckoutService();
    service.seedInventory({ sku: "SKU-WIDGET", availableStock: 10 });
    service.seedOrder({
      orderId: "ord-1001",
      sku: "SKU-WIDGET",
      quantity: 2,
      amount: 199,
      status: "PENDING",
    });

    const server = createCheckoutHttpServer(service);
    servers.push(server);
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", () => resolve())
    );
    const { port } = server.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${port}`;

    // 1. First payment deducts 2 from 10 -> remainingStock = 8
    const first = await fetch(`${baseUrl}/api/orders/ord-1001/pay`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ idempotencyKey: "idem-key-1", amount: 199 }),
    });
    expect(first.status).toBe(200);
    const body1 = (await first.json()) as PayOrderResponse;
    expect(body1).toMatchObject({
      orderId: "ord-1001",
      status: "PAID",
      remainingStock: 8,
      replayed: false,
    });

    // 2. Duplicate retry with SAME idempotencyKey replays without deducting again
    const second = await fetch(`${baseUrl}/api/orders/ord-1001/pay`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ idempotencyKey: "idem-key-1", amount: 199 }),
    });
    expect(second.status).toBe(200);
    const body2 = (await second.json()) as PayOrderResponse;
    expect(body2.paymentId).toBe(body1.paymentId);
    expect(body2.remainingStock).toBe(8);
    expect(body2.replayed).toBe(true);

    // 3. Second retry with DIFFERENT idempotencyKey for already-paid order STILL does NOT deduct again
    const third = await fetch(`${baseUrl}/api/orders/ord-1001/pay`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ idempotencyKey: "idem-key-2", amount: 199 }),
    });
    expect(third.status).toBe(200);
    const body3 = (await third.json()) as PayOrderResponse;
    expect(body3.paymentId).toBe(body1.paymentId);
    expect(body3.remainingStock).toBe(8);
    expect(body3.replayed).toBe(true);
    expect(service.getStock("SKU-WIDGET")).toBe(8);
  });
});
