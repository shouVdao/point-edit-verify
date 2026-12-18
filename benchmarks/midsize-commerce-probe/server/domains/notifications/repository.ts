import type { NotificationRecord } from "../../../shared/domain-types.js";
import type { InMemoryDb } from "../../infra/in-memory-db.js";

export class NotificationRepository {
  constructor(private readonly db: InMemoryDb) {}

  save(notification: NotificationRecord): void {
    this.db.collection("notifications").set(notification.notificationId, notification);
  }

  find(notificationId: string): NotificationRecord | undefined {
    return this.db.collection("notifications").get(notificationId);
  }

  findByEventKey(eventKey: string): NotificationRecord | undefined {
    for (const notification of this.db.collection("notifications").values()) {
      if (notification.eventKey === eventKey) {
        return notification;
      }
    }
    return undefined;
  }

  /** Inserts the first notification for an event key; repeats return the original. */
  upsertByEventKey(notification: NotificationRecord): NotificationRecord {
    const existing = this.findByEventKey(notification.eventKey);
    if (existing) {
      return existing;
    }
    this.save(notification);
    return notification;
  }

  list(): NotificationRecord[] {
    return [...this.db.collection("notifications").values()].sort(
      (left, right) =>
        left.createdAt.localeCompare(right.createdAt) ||
        left.notificationId.localeCompare(right.notificationId)
    );
  }
}
