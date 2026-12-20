import { randomUUID } from "node:crypto";

/**
 * In-memory async event bus with subscriber dispatch and test observability.
 */
export class EventBus {
  constructor({ db = null } = {}) {
    this._db = db;
    /** @type {Array<(event: any) => Promise<void> | void>} */
    this._subscribers = [];
    /** @type {Array<any>} */
    this.published = [];
    /** Tracks whether publish was ever called inside an open DB transaction. */
    this.publishedWhileInTx = false;
    /** @type {null | ((event: any) => Promise<void> | void)} */
    this._publishInterceptor = null;
  }

  /** @param {(event: any) => Promise<void> | void} handler */
  subscribe(handler) {
    this._subscribers.push(handler);
  }

  /** @param {null | ((event: any) => Promise<void> | void)} fn */
  setPublishInterceptor(fn) {
    this._publishInterceptor = fn;
  }

  /** @param {any} event */
  async publish(event) {
    if (this._db && this._db.isInTransaction()) {
      this.publishedWhileInTx = true;
    }
    if (this._publishInterceptor) {
      await this._publishInterceptor(event);
    }
    const cloned = structuredClone(event);
    this.published.push(cloned);
    for (const sub of this._subscribers) {
      await sub(structuredClone(cloned));
    }
  }
}

/**
 * Outbox relay responsible for delivering persisted outbox events to the bus.
 */
export class OutboxRelay {
  constructor({ db, bus }) {
    this.db = db;
    this.bus = bus;
  }

  async relayPending() {
    return { published: 0, failed: 0 };
  }
}

/**
 * Downstream consumer that persists settlement notifications into its own DB.
 */
export class NotificationConsumer {
  /**
   * @param {{
   *   db: import('./database.mjs').InMemoryDatabase,
   *   hooks?: {
   *     beforeNotificationWrite?: (event: any) => void | Promise<void>,
   *     afterNotificationWrite?: (event: any) => void | Promise<void>,
   *   }
   * }} options
   */
  constructor({ db, hooks = {} }) {
    this.db = db;
    this.hooks = hooks;
  }

  /**
   * Writes the notification record to the target database (invoking optional hooks).
   * Keep using this helper so downstream observers/tests can hook the write seam.
   */
  async recordNotification(event, db = this.db) {
    if (this.hooks.beforeNotificationWrite) {
      await this.hooks.beforeNotificationWrite(event);
    }
    const notifications = db.getTable("notifications");
    const notifId = `notif-${notifications.size + 1}-${event.eventId}`;
    notifications.set(notifId, {
      notifId,
      eventId: event.eventId,
      orderId: event.payload.orderId,
      tenantId: event.payload.tenantId,
      settlementId: event.payload.settlementId,
      amountCents: event.payload.amountCents,
    });
    if (this.hooks.afterNotificationWrite) {
      await this.hooks.afterNotificationWrite(event);
    }
  }

  async handleEvent(event) {
    await this.recordNotification(event, this.db);
    return { handled: true, deduplicated: false };
  }
}

/**
 * OrderSettlementService: handles order settlement requests.
 */
export class OrderSettlementService {
  constructor({ db, bus, relay = null }) {
    this.db = db;
    this.bus = bus;
    this.relay = relay;
  }

  /**
   * @param {{ tenantId: string, idempotencyKey: string, orderId: string, amountCents: number }} input
   */
  async settleOrder({ tenantId, idempotencyKey, orderId, amountCents }) {
    const orders = this.db.getTable("orders");
    const order = orders.get(orderId);
    if (!order) {
      return { status: 404, body: { error: "Order not found" } };
    }
    if (typeof amountCents !== "number" || amountCents !== order.amountCents) {
      return { status: 400, body: { error: "Amount mismatch" } };
    }

    const settlementId = `stl-${randomUUID().slice(0, 8)}`;
    order.status = "settled";
    orders.set(orderId, order);

    const settlements = this.db.getTable("settlements");
    settlements.set(settlementId, {
      settlementId,
      orderId,
      tenantId,
      amountCents,
      idempotencyKey,
    });

    const event = {
      eventId: `evt-${randomUUID().slice(0, 8)}`,
      type: "OrderSettled",
      payload: { settlementId, orderId, tenantId, amountCents },
    };

    if (this.bus) {
      await this.bus.publish(event);
    }

    return {
      status: 200,
      body: {
        settlementId,
        orderId,
        amountCents,
        replayed: false,
      },
    };
  }
}

/**
 * HTTP-style handler wrapper.
 */
export async function httpHandleSettle(service, req) {
  try {
    return await service.settleOrder(req);
  } catch (err) {
    return {
      status: 500,
      body: { error: err instanceof Error ? err.message : String(err) },
    };
  }
}
