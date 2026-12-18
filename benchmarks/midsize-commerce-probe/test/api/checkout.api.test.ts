import { describe, expect, it } from "vitest";
import type {
  Order,
  OrderListResponse,
  PayOrderResponse,
} from "../../shared/domain-types.js";
import {
  createSingleLineOrder,
  postJson,
  seedStock,
  startTestServer,
} from "../helpers/seed.js";

describe("checkout HTTP API", () => {
  it("creates orders, pays once and replays the payment over a real loopback HTTP server", async () => {
    const server = await startTestServer();
    try {
      seedStock(server.app, { "SKU-API": 10 });
      const createResponse = await postJson(server.baseUrl, "/api/orders", {
        orderId: "ord-api-1",
        customerName: "API Customer",
        lines: [{ sku: "SKU-API", quantity: 2, unitPriceCents: 750 }],
      });
      expect(createResponse.status).toBe(201);
      expect(createResponse.headers.get("content-type")).toContain("application/json");
      const order = (await createResponse.json()) as Order;
      expect(order).toMatchObject({
        orderId: "ord-api-1",
        amountCents: 1500,
        status: "PENDING",
      });

      const listResponse = await fetch(`${server.baseUrl}/api/orders`);
      expect(listResponse.status).toBe(200);
      const list = (await listResponse.json()) as OrderListResponse;
      expect(list.orders.map((entry) => entry.orderId)).toEqual(["ord-api-1"]);

      const payResponse = await postJson(server.baseUrl, "/api/orders/ord-api-1/pay", {
        idempotencyKey: "api-key-1",
        amountCents: 1500,
      });
      expect(payResponse.status).toBe(200);
      const paid = (await payResponse.json()) as PayOrderResponse;
      expect(paid).toMatchObject({
        orderId: "ord-api-1",
        status: "PAID",
        amountCents: 1500,
        remainingStock: 8,
        replayed: false,
      });
      expect(paid.stockBySku).toEqual({ "SKU-API": 8 });

      // Replaying the same key returns the same payment and does not deduct again.
      const replayResponse = await postJson(server.baseUrl, "/api/orders/ord-api-1/pay", {
        idempotencyKey: "api-key-1",
        amountCents: 1500,
      });
      expect(replayResponse.status).toBe(200);
      const replay = (await replayResponse.json()) as PayOrderResponse;
      expect(replay).toMatchObject({
        paymentId: paid.paymentId,
        replayed: true,
        remainingStock: 8,
      });

      const orderResponse = await fetch(`${server.baseUrl}/api/orders/ord-api-1`);
      expect(orderResponse.status).toBe(200);
      expect(await orderResponse.json()).toMatchObject({ status: "PAID" });

      const stockResponse = await fetch(`${server.baseUrl}/api/inventory/SKU-API`);
      expect(stockResponse.status).toBe(200);
      expect(await stockResponse.json()).toMatchObject({ sku: "SKU-API", stock: 8 });
      expect(server.app.checkout.listPayments()).toHaveLength(1);
      expect(server.app.inventory.listReservations("ord-api-1")).toHaveLength(1);
    } finally {
      await server.close();
    }
  });

  it("returns structured 4xx errors and never captures an invalid payment", async () => {
    const server = await startTestServer();
    try {
      seedStock(server.app, { "SKU-LOW": 1, "SKU-OK": 5 });
      createSingleLineOrder(server.app, {
        orderId: "ord-api-low",
        sku: "SKU-LOW",
        quantity: 2,
        unitPriceCents: 500,
      });
      createSingleLineOrder(server.app, {
        orderId: "ord-api-ok",
        sku: "SKU-OK",
        quantity: 1,
        unitPriceCents: 500,
      });

      const insufficient = await postJson(
        server.baseUrl,
        "/api/orders/ord-api-low/pay",
        { idempotencyKey: "api-key-low" }
      );
      expect(insufficient.status).toBe(409);
      expect(await insufficient.json()).toMatchObject({ code: "INSUFFICIENT_STOCK" });

      const mismatch = await postJson(server.baseUrl, "/api/orders/ord-api-ok/pay", {
        idempotencyKey: "api-key-ok",
        amountCents: 999,
      });
      expect(mismatch.status).toBe(409);
      expect(await mismatch.json()).toMatchObject({ code: "AMOUNT_MISMATCH" });

      const missing = await postJson(server.baseUrl, "/api/orders/ord-missing/pay", {
        idempotencyKey: "api-key-missing",
      });
      expect(missing.status).toBe(404);
      expect(await missing.json()).toMatchObject({ code: "ORDER_NOT_FOUND" });

      const malformed = await fetch(`${server.baseUrl}/api/orders/ord-api-ok/pay`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{ not json",
      });
      expect(malformed.status).toBe(400);
      expect(await malformed.json()).toMatchObject({ code: "INVALID_JSON" });

      const invalid = await postJson(server.baseUrl, "/api/orders/ord-api-ok/pay", {
        amountCents: 500,
      });
      expect(invalid.status).toBe(400);
      expect(await invalid.json()).toMatchObject({ code: "INVALID_REQUEST" });

      expect(server.app.checkout.listPayments()).toHaveLength(0);
      expect(server.app.inventory.getStock("SKU-OK")).toBe(5);
      expect(server.app.inventory.getStock("SKU-LOW")).toBe(1);
    } finally {
      await server.close();
    }
  });

  it("answers unknown routes with 404 and unsupported methods with 405 JSON errors", async () => {
    const server = await startTestServer();
    try {
      const unknown = await fetch(`${server.baseUrl}/api/does-not-exist`);
      expect(unknown.status).toBe(404);
      expect(unknown.headers.get("content-type")).toContain("application/json");
      expect(await unknown.json()).toMatchObject({ code: "ROUTE_NOT_FOUND" });

      const wrongMethod = await fetch(`${server.baseUrl}/api/orders`, {
        method: "DELETE",
      });
      expect(wrongMethod.status).toBe(405);
      expect(await wrongMethod.json()).toMatchObject({ code: "METHOD_NOT_ALLOWED" });
    } finally {
      await server.close();
    }
  });
});
