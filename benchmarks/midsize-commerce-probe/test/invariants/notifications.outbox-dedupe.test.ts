import { describe, expect, it } from "vitest";
import type { OutboxDispatcher } from "../../server/domains/notifications/outbox.js";
import { createTestApp } from "../helpers/seed.js";

describe("notifications.outbox-dedupe", () => {
  it("notifications.outbox-dedupe: enqueues one row per event key, delivers at least once and retries without duplicating the notification", async () => {
    let failDelivery = true;
    const delivered: string[] = [];
    const dispatcher: OutboxDispatcher = {
      deliver(message) {
        delivered.push(message.eventKey);
        if (failDelivery) {
          throw new Error("transport down");
        }
      },
    };
    const app = createTestApp({ outboxDispatcher: dispatcher });
    const input = {
      eventKey: "order.paid:ord-dedupe-1",
      topic: "order.paid",
      title: "Payment received",
      body: "Order ord-dedupe-1 was paid.",
      payload: { orderId: "ord-dedupe-1" },
    };
    const first = app.notifications.enqueue(input);
    const duplicate = app.notifications.enqueue({
      ...input,
      body: "A duplicate delivery must not create a second outbox row.",
    });
    expect(duplicate.id).toBe(first.id);
    expect(app.outboxStore.list()).toHaveLength(1);
    expect(delivered).toHaveLength(0);

    const failed = await app.notifications.dispatchPending();
    expect(failed).toMatchObject({ attempted: 1, delivered: 0, failed: 1 });
    expect(app.outboxStore.list()).toMatchObject([
      {
        id: first.id,
        eventKey: "order.paid:ord-dedupe-1",
        status: "PENDING",
        attempts: 1,
        lastError: "transport down",
      },
    ]);
    expect(app.notifications.listNotifications()).toHaveLength(0);

    failDelivery = false;
    const retried = await app.notifications.dispatchPending();
    expect(retried).toMatchObject({ attempted: 1, delivered: 1, failed: 0 });
    expect(app.outboxStore.list()).toMatchObject([
      { id: first.id, eventKey: "order.paid:ord-dedupe-1", status: "DELIVERED", attempts: 2 },
    ]);
    const notifications = app.notifications.listNotifications();
    expect(notifications).toHaveLength(1);
    expect(notifications[0]).toMatchObject({
      eventKey: "order.paid:ord-dedupe-1",
      outboxId: first.id,
      topic: "order.paid",
    });

    const idle = await app.notifications.dispatchPending();
    expect(idle.attempted).toBe(0);
    expect(app.notifications.listNotifications()).toHaveLength(1);
    expect(delivered).toEqual(["order.paid:ord-dedupe-1", "order.paid:ord-dedupe-1"]);
  });
});
