import type {
  DispatchOutboxResponse,
  NotificationRecord,
  OutboxDeliveryResult,
  OutboxMessage,
  OutboxStatus,
} from "../../../shared/domain-types.js";
import { DomainError } from "../../../shared/http.js";
import type { IdGenerator } from "../../../shared/ids.js";
import type { Clock } from "../../infra/clock.js";
import type { OutboxStore } from "../../infra/outbox-store.js";
import {
  deliverOutboxMessage,
  type EnqueueNotificationInput,
  type OutboxDispatcher,
} from "./outbox.js";
import type { NotificationRepository } from "./repository.js";

export interface NotificationsServiceDeps {
  notifications: NotificationRepository;
  outboxStore: OutboxStore;
  dispatcher: OutboxDispatcher;
  clock: Clock;
  ids: IdGenerator;
}

function requireText(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new DomainError("INVALID_NOTIFICATION", `${field} must be a non-empty string.`, 400);
  }
  return value.trim();
}

/**
 * Transactional outbox + notification read model.
 *
 * `enqueue` only writes a PENDING row, deduplicated by event key; it never
 * calls the dispatcher. Delivery happens after the surrounding business
 * transaction commits (or on an explicit retry). Concurrent deliveries of the
 * same message share one in-flight attempt.
 */
export class NotificationsService {
  private readonly deliveryInFlight = new Map<string, Promise<OutboxDeliveryResult>>();

  constructor(private readonly deps: NotificationsServiceDeps) {}

  enqueue(input: EnqueueNotificationInput): OutboxMessage {
    const eventKey = requireText(input.eventKey, "eventKey");
    const topic = requireText(input.topic, "topic");
    const title = requireText(input.title, "title");
    const body = requireText(input.body, "body");
    const existing = this.deps.outboxStore.getByEventKey(eventKey);
    if (existing) {
      return existing;
    }
    const message: OutboxMessage = {
      id: this.deps.ids.next("outbox"),
      eventKey,
      topic,
      title,
      body,
      payload: { ...(input.payload ?? {}) },
      status: "PENDING",
      attempts: 0,
      createdAt: this.deps.clock.now().toISOString(),
    };
    return this.deps.outboxStore.enqueue(message);
  }

  dispatchMessage(messageId: string): Promise<OutboxDeliveryResult> {
    const running = this.deliveryInFlight.get(messageId);
    if (running) {
      return running;
    }
    const attempt = deliverOutboxMessage(this.deps, messageId);
    this.deliveryInFlight.set(messageId, attempt);
    const cleanup = (): void => {
      if (this.deliveryInFlight.get(messageId) === attempt) {
        this.deliveryInFlight.delete(messageId);
      }
    };
    void attempt.then(cleanup, cleanup);
    return attempt;
  }

  /** Retries every PENDING outbox message once, in creation order. */
  async dispatchPending(): Promise<DispatchOutboxResponse> {
    const pending = this.deps.outboxStore.list({ status: "PENDING" });
    const results: OutboxDeliveryResult[] = [];
    for (const message of pending) {
      results.push(await this.dispatchMessage(message.id));
    }
    return {
      attempted: results.length,
      delivered: results.filter((result) => result.delivered).length,
      failed: results.filter((result) => !result.delivered).length,
      results,
    };
  }

  listNotifications(): NotificationRecord[] {
    return this.deps.notifications.list();
  }

  listOutbox(filter?: { status?: OutboxStatus }): OutboxMessage[] {
    return this.deps.outboxStore.list(filter);
  }

  findOutboxByEventKey(eventKey: string): OutboxMessage | undefined {
    return this.deps.outboxStore.getByEventKey(eventKey);
  }

  getOutboxMessage(id: string): OutboxMessage | undefined {
    return this.deps.outboxStore.getById(id);
  }
}
