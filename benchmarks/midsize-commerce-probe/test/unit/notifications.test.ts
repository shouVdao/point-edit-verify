import { describe, expect, it } from "vitest";
import type { OutboxDispatcher } from "../../server/domains/notifications/outbox.js";
import { createTestApp, TEST_CLOCK_INSTANT } from "../helpers/seed.js";

function eventInput(eventKey: string) {
  return {
    eventKey,
    topic: "order.paid",
    title: "Payment received",
    body: `Payment for ${eventKey} was received.`,
    payload: { source: "unit-test" },
  };
}

describe("notifications service", () => {
  it("enqueues one outbox row per event key and deduplicates repeats", () => {
    const app = createTestApp();
    const first = app.notifications.enqueue(eventInput("order.paid:ord-n-1"));
    const duplicate = app.notifications.enqueue(eventInput("order.paid:ord-n-1"));
    expect(duplicate.id).toBe(first.id);
    expect(first).toMatchObject({
      eventKey: "order.paid:ord-n-1",
      topic: "order.paid",
      status: "PENDING",
      attempts: 0,
      createdAt: TEST_CLOCK_INSTANT,
    });
    expect(app.outboxStore.list()).toHaveLength(1);
    expect(app.notifications.listNotifications()).toHaveLength(0);
  });

  it("delivers pending messages once and records one notification per event key", async () => {
    const delivered: string[] = [];
    const dispatcher: OutboxDispatcher = {
      deliver(message) {
        delivered.push(message.eventKey);
      },
    };
    const app = createTestApp({ outboxDispatcher: dispatcher });
    const message = app.notifications.enqueue(eventInput("order.paid:ord-n-2"));
    const report = await app.notifications.dispatchPending();
    expect(report).toMatchObject({ attempted: 1, delivered: 1, failed: 0 });
    expect(delivered).toEqual(["order.paid:ord-n-2"]);
    expect(app.outboxStore.list({ status: "DELIVERED" })).toHaveLength(1);
    expect(app.outboxStore.list({ status: "PENDING" })).toHaveLength(0);
    expect(message.status).toBe("PENDING");
    const notifications = app.notifications.listNotifications();
    expect(notifications).toHaveLength(1);
    expect(notifications[0]).toMatchObject({
      eventKey: "order.paid:ord-n-2",
      outboxId: message.id,
      topic: "order.paid",
      createdAt: TEST_CLOCK_INSTANT,
    });
    const second = await app.notifications.dispatchPending();
    expect(second).toMatchObject({ attempted: 0, delivered: 0, failed: 0, results: [] });
    expect(delivered).toHaveLength(1);
    expect(app.notifications.listNotifications()).toHaveLength(1);
  });

  it("keeps a failed delivery pending and delivers it on retry without duplicating the notification", async () => {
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
    const message = app.notifications.enqueue(eventInput("refund.completed:rf-n-1"));
    const first = await app.notifications.dispatchPending();
    expect(first).toMatchObject({ attempted: 1, delivered: 0, failed: 1 });
    expect(first.results[0]?.error).toBe("transport down");
    const pending = app.outboxStore.list({ status: "PENDING" });
    expect(pending).toHaveLength(1);
    expect(pending[0]).toMatchObject({
      id: message.id,
      status: "PENDING",
      attempts: 1,
      lastError: "transport down",
    });
    expect(app.notifications.listNotifications()).toHaveLength(0);

    failDelivery = false;
    const second = await app.notifications.dispatchPending();
    expect(second).toMatchObject({ attempted: 1, delivered: 1, failed: 0 });
    const deliveredRows = app.outboxStore.list({ status: "DELIVERED" });
    expect(deliveredRows).toHaveLength(1);
    expect(deliveredRows[0]).toMatchObject({
      id: message.id,
      status: "DELIVERED",
      attempts: 2,
      deliveredAt: TEST_CLOCK_INSTANT,
    });
    expect(app.notifications.listNotifications()).toHaveLength(1);
    expect(delivered).toEqual(["refund.completed:rf-n-1", "refund.completed:rf-n-1"]);

    const third = await app.notifications.dispatchPending();
    expect(third.attempted).toBe(0);
    expect(app.notifications.listNotifications()).toHaveLength(1);
  });
});
