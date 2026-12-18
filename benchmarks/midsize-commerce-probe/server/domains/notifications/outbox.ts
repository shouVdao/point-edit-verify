import type {
  OutboxDeliveryResult,
  OutboxMessage,
  RefundRecord,
} from "../../../shared/domain-types.js";
import { DomainError } from "../../../shared/http.js";
import type { IdGenerator } from "../../../shared/ids.js";
import type { Clock } from "../../infra/clock.js";
import type { OutboxStore } from "../../infra/outbox-store.js";
import type { NotificationRepository } from "./repository.js";

/**
 * Transport port that delivers one outbox message to the notification channel.
 * It may throw/reject; the caller then leaves the row PENDING for retry.
 */
export interface OutboxDispatcher {
  deliver(message: OutboxMessage): Promise<void> | void;
}

/** Deterministic in-process transport used when nothing is injected. */
export function createDefaultOutboxDispatcher(): OutboxDispatcher {
  return {
    async deliver() {
      // Deliberately side-effect free: delivery is recorded on the outbox row
      // and in the notifications table by `deliverOutboxMessage`.
    },
  };
}

export interface EnqueueNotificationInput {
  eventKey: string;
  topic: string;
  title: string;
  body: string;
  payload?: Record<string, unknown>;
}

/** Event key for the single notification emitted when a refund completes. */
export function refundCompletedEventKey(refundId: string): string {
  return `refund.completed:${refundId}`;
}

export function buildRefundCompletedNotification(
  refund: RefundRecord
): EnqueueNotificationInput {
  return {
    eventKey: refundCompletedEventKey(refund.refundId),
    topic: "refund.completed",
    title: "Refund completed",
    body: `Refund ${refund.refundId} for order ${refund.orderId} was completed.`,
    payload: {
      refundId: refund.refundId,
      orderId: refund.orderId,
      paymentId: refund.paymentId,
      amountCents: refund.amountCents,
      completedAt: refund.completedAt ?? null,
    },
  };
}

export interface OutboxDeliveryDeps {
  outboxStore: OutboxStore;
  dispatcher: OutboxDispatcher;
  notifications: NotificationRepository;
  clock: Clock;
  ids: IdGenerator;
}

/**
 * Delivers one outbox row at least once. A dispatcher failure is recorded on
 * the row (still PENDING, attempts + 1) and returned as `delivered: false`; it
 * never escapes to the caller. Success marks the row DELIVERED and inserts the
 * notification record keyed by event key (deduplicated on retries).
 */
export async function deliverOutboxMessage(
  deps: OutboxDeliveryDeps,
  messageId: string
): Promise<OutboxDeliveryResult> {
  const message = deps.outboxStore.getById(messageId);
  if (!message) {
    throw new DomainError(
      "OUTBOX_MESSAGE_NOT_FOUND",
      `Outbox message ${messageId} was not found.`,
      404
    );
  }
  if (message.status === "DELIVERED") {
    const notification = deps.notifications.findByEventKey(message.eventKey);
    return {
      outbox: message,
      delivered: true,
      ...(notification ? { notification } : {}),
    };
  }

  try {
    await deps.dispatcher.deliver(message);
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    const failed: OutboxMessage = {
      ...message,
      attempts: message.attempts + 1,
      lastError: errorMessage,
    };
    deps.outboxStore.update(failed);
    return { outbox: failed, delivered: false, error: errorMessage };
  }

  const deliveredAt = deps.clock.now().toISOString();
  const { lastError: _ignoredLastError, ...withoutError } = message;
  const delivered: OutboxMessage = {
    ...withoutError,
    status: "DELIVERED",
    attempts: message.attempts + 1,
    deliveredAt,
  };
  deps.outboxStore.update(delivered);
  const notification = deps.notifications.upsertByEventKey({
    notificationId: deps.ids.next("notification"),
    eventKey: message.eventKey,
    outboxId: message.id,
    topic: message.topic,
    title: message.title,
    body: message.body,
    createdAt: deliveredAt,
  });
  return { outbox: delivered, delivered: true, notification };
}
