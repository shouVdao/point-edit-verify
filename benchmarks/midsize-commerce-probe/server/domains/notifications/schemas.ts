import type {
  DispatchOutboxResponse,
  NotificationRecord,
  OutboxMessage,
  OutboxStatus,
} from "../../../shared/domain-types.js";
import { DomainError } from "../../../shared/http.js";

export function parseOutboxStatusQuery(value: string | null): OutboxStatus | undefined {
  if (value === null || value === "") {
    return undefined;
  }
  if (value !== "PENDING" && value !== "DELIVERED") {
    throw new DomainError(
      "INVALID_QUERY",
      'status must be either "PENDING" or "DELIVERED".',
      400
    );
  }
  return value;
}

export function toNotificationListResponse(
  notifications: readonly NotificationRecord[]
): { notifications: NotificationRecord[] } {
  return {
    notifications: notifications.map((notification) => ({
      notificationId: notification.notificationId,
      eventKey: notification.eventKey,
      outboxId: notification.outboxId,
      topic: notification.topic,
      title: notification.title,
      body: notification.body,
      createdAt: notification.createdAt,
      ...(notification.readAt === undefined ? {} : { readAt: notification.readAt }),
    })),
  };
}

export function toOutboxListResponse(messages: readonly OutboxMessage[]): {
  messages: OutboxMessage[];
} {
  return { messages: messages.map((message) => ({ ...message })) };
}

export function toDispatchOutboxResponse(
  result: DispatchOutboxResponse
): DispatchOutboxResponse {
  return {
    attempted: result.attempted,
    delivered: result.delivered,
    failed: result.failed,
    results: result.results.map((entry) => ({
      outbox: { ...entry.outbox },
      delivered: entry.delivered,
      ...(entry.notification ? { notification: entry.notification } : {}),
      ...(entry.error === undefined ? {} : { error: entry.error }),
    })),
  };
}
