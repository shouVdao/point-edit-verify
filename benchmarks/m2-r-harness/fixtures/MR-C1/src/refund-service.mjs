import { randomUUID } from "node:crypto";

/**
 * PartialRefundService: processes synchronous partial refunds against paid orders.
 */
export class PartialRefundService {
  /** @param {{ db: import('./database.mjs').InMemoryDatabase }} options */
  constructor({ db }) {
    this.db = db;
  }

  /**
   * @param {{ orderId: string, refundRequestId: string, amountCents: number, reason?: string }} req
   */
  async refundOrder({ orderId, refundRequestId, amountCents, reason = "" }) {
    const orders = this.db.getTable("orders");
    const order = orders.get(orderId);
    if (!order) {
      return { status: 404, body: { error: "Order not found", code: "ORDER_NOT_FOUND" } };
    }

    const refundId = `rfnd-${randomUUID().slice(0, 8)}`;
    order.refundedCents += amountCents;
    orders.set(orderId, order);

    const refunds = this.db.getTable("refunds");
    refunds.set(refundId, {
      refundId,
      orderId,
      refundRequestId,
      amountCents,
      reason,
    });

    return {
      status: 200,
      body: {
        refundId,
        orderId,
        amountCents,
        remainingRefundableCents: order.totalPaidCents - order.refundedCents,
        replayed: false,
      },
    };
  }
}
