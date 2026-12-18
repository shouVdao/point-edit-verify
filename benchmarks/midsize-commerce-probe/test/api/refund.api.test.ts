import { describe, expect, it } from "vitest";
import type {
  InventoryItemResponse,
  NotificationListResponse,
  OutboxListResponse,
  PayOrderResponse,
  RefundCompletionResult,
  RefundListResponse,
  RefundRecord,
} from "../../shared/domain-types.js";
import {
  createSingleLineOrder,
  postJson,
  seedStock,
  startTestServer,
} from "../helpers/seed.js";

describe("refund HTTP API", () => {
  it("creates, lists and completes a refund end to end over real HTTP", async () => {
    const server = await startTestServer();
    try {
      seedStock(server.app, { "SKU-API-REF": 10 });
      createSingleLineOrder(server.app, {
        orderId: "ord-api-ref",
        sku: "SKU-API-REF",
        quantity: 1,
        unitPriceCents: 2500,
      });
      const payResponse = await postJson(server.baseUrl, "/api/orders/ord-api-ref/pay", {
        idempotencyKey: "api-ref-pay",
      });
      expect(payResponse.status).toBe(200);
      const paid = (await payResponse.json()) as PayOrderResponse;
      expect(paid.paymentId).toBeTruthy();

      const createResponse = await postJson(server.baseUrl, "/api/refunds", {
        orderId: "ord-api-ref",
        amountCents: 2500,
        reason: "Broken on arrival",
      });
      expect(createResponse.status).toBe(201);
      const refund = (await createResponse.json()) as RefundRecord;
      expect(refund).toMatchObject({
        orderId: "ord-api-ref",
        paymentId: paid.paymentId,
        amountCents: 2500,
        reason: "Broken on arrival",
        status: "PENDING",
      });

      const listResponse = await fetch(`${server.baseUrl}/api/refunds`);
      expect(listResponse.status).toBe(200);
      expect(((await listResponse.json()) as RefundListResponse).refunds).toHaveLength(1);

      const getResponse = await fetch(`${server.baseUrl}/api/refunds/${refund.refundId}`);
      expect(getResponse.status).toBe(200);
      expect(await getResponse.json()).toMatchObject({ refundId: refund.refundId, status: "PENDING" });

      const completeResponse = await postJson(
        server.baseUrl,
        `/api/refunds/${refund.refundId}/complete`,
        {}
      );
      expect(completeResponse.status).toBe(200);
      const completed = (await completeResponse.json()) as RefundCompletionResult;
      expect(completed).toMatchObject({
        replayed: false,
        restockedQuantity: 1,
        delivered: true,
      });
      expect(completed.refund).toMatchObject({
        refundId: refund.refundId,
        status: "COMPLETED",
      });
      expect(completed.outbox).toMatchObject({
        eventKey: `refund.completed:${refund.refundId}`,
        topic: "refund.completed",
        status: "DELIVERED",
      });
      expect(completed.notification).toMatchObject({
        eventKey: `refund.completed:${refund.refundId}`,
      });

      const stockResponse = await fetch(`${server.baseUrl}/api/inventory/SKU-API-REF`);
      expect(stockResponse.status).toBe(200);
      const stock = (await stockResponse.json()) as InventoryItemResponse;
      expect(stock.stock).toBe(10);
      expect(stock.reservations).toHaveLength(1);
      expect(stock.reservations[0]?.status).toBe("RESTOCKED");

      const notificationsResponse = await fetch(`${server.baseUrl}/api/notifications`);
      expect(notificationsResponse.status).toBe(200);
      const notifications = (await notificationsResponse.json()) as NotificationListResponse;
      expect(notifications.notifications).toHaveLength(1);
      expect(notifications.notifications[0]).toMatchObject({
        eventKey: `refund.completed:${refund.refundId}`,
        outboxId: completed.outbox?.id,
      });

      const outboxResponse = await fetch(
        `${server.baseUrl}/api/notifications/outbox?status=DELIVERED`
      );
      expect(outboxResponse.status).toBe(200);
      const outbox = (await outboxResponse.json()) as OutboxListResponse;
      expect(outbox.messages).toHaveLength(1);
      expect(outbox.messages[0]).toMatchObject({
        eventKey: `refund.completed:${refund.refundId}`,
        status: "DELIVERED",
      });

      // Repeating completion replays without any extra stock or notification.
      const replayResponse = await postJson(
        server.baseUrl,
        `/api/refunds/${refund.refundId}/complete`,
        {}
      );
      expect(replayResponse.status).toBe(200);
      const replay = (await replayResponse.json()) as RefundCompletionResult;
      expect(replay).toMatchObject({ replayed: true, restockedQuantity: 0 });
      expect(replay.refund.status).toBe("COMPLETED");
      const stockAfterReplay = (await (
        await fetch(`${server.baseUrl}/api/inventory/SKU-API-REF`)
      ).json()) as InventoryItemResponse;
      expect(stockAfterReplay.stock).toBe(10);
      expect(server.app.inventory.listRestocks(refund.refundId)).toHaveLength(1);
      expect(server.app.outboxStore.list()).toHaveLength(1);
      expect(server.app.notifications.listNotifications()).toHaveLength(1);

      const badStatus = await fetch(
        `${server.baseUrl}/api/notifications/outbox?status=BOGUS`
      );
      expect(badStatus.status).toBe(400);
      expect(await badStatus.json()).toMatchObject({ code: "INVALID_QUERY" });
    } finally {
      await server.close();
    }
  });

  it("returns structured validation and state errors without side effects", async () => {
    const server = await startTestServer();
    try {
      seedStock(server.app, { "SKU-API-REF2": 4 });
      createSingleLineOrder(server.app, {
        orderId: "ord-api-ref2",
        sku: "SKU-API-REF2",
        quantity: 1,
        unitPriceCents: 2000,
      });

      const unpaid = await postJson(server.baseUrl, "/api/refunds", {
        orderId: "ord-api-ref2",
        amountCents: 2000,
      });
      expect(unpaid.status).toBe(409);
      expect(await unpaid.json()).toMatchObject({ code: "ORDER_NOT_PAID" });

      const payResponse = await postJson(server.baseUrl, "/api/orders/ord-api-ref2/pay", {
        idempotencyKey: "api-ref2-pay",
      });
      expect(payResponse.status).toBe(200);

      const tooMuch = await postJson(server.baseUrl, "/api/refunds", {
        orderId: "ord-api-ref2",
        amountCents: 2001,
      });
      expect(tooMuch.status).toBe(409);
      expect(await tooMuch.json()).toMatchObject({ code: "REFUND_EXCEEDS_PAYMENT" });

      const zero = await postJson(server.baseUrl, "/api/refunds", {
        orderId: "ord-api-ref2",
        amountCents: 0,
      });
      expect(zero.status).toBe(400);
      expect(await zero.json()).toMatchObject({ code: "INVALID_REFUND_AMOUNT" });

      const unknownOrder = await postJson(server.baseUrl, "/api/refunds", {
        orderId: "ord-missing",
        amountCents: 100,
      });
      expect(unknownOrder.status).toBe(404);
      expect(await unknownOrder.json()).toMatchObject({ code: "ORDER_NOT_FOUND" });

      const missingRefund = await postJson(
        server.baseUrl,
        "/api/refunds/rf-missing/complete",
        {}
      );
      expect(missingRefund.status).toBe(404);
      expect(await missingRefund.json()).toMatchObject({ code: "REFUND_NOT_FOUND" });

      const malformed = await fetch(`${server.baseUrl}/api/refunds`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{ nope",
      });
      expect(malformed.status).toBe(400);
      expect(await malformed.json()).toMatchObject({ code: "INVALID_JSON" });

      expect(server.app.refund.listRefunds()).toHaveLength(0);
      expect(server.app.inventory.getStock("SKU-API-REF2")).toBe(3);
      expect(server.app.inventory.listRestocks()).toHaveLength(0);
      expect(server.app.outboxStore.list()).toHaveLength(0);
      expect(server.app.notifications.listNotifications()).toHaveLength(0);
    } finally {
      await server.close();
    }
  });
});
