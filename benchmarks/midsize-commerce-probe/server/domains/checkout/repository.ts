import type { Order, PaymentRecord } from "../../../shared/domain-types.js";
import type { InMemoryDb } from "../../infra/in-memory-db.js";

export class OrderRepository {
  constructor(private readonly db: InMemoryDb) {}

  save(order: Order): void {
    this.db.collection("orders").set(order.orderId, order);
  }

  find(orderId: string): Order | undefined {
    return this.db.collection("orders").get(orderId);
  }

  list(): Order[] {
    return [...this.db.collection("orders").values()].sort(
      (left, right) =>
        left.createdAt.localeCompare(right.createdAt) || left.orderId.localeCompare(right.orderId)
    );
  }
}

export class PaymentRepository {
  constructor(private readonly db: InMemoryDb) {}

  save(payment: PaymentRecord): void {
    this.db.collection("payments").set(payment.paymentId, payment);
  }

  findById(paymentId: string): PaymentRecord | undefined {
    return this.db.collection("payments").get(paymentId);
  }

  findByOrderId(orderId: string): PaymentRecord | undefined {
    for (const payment of this.db.collection("payments").values()) {
      if (payment.orderId === orderId) {
        return payment;
      }
    }
    return undefined;
  }

  list(): PaymentRecord[] {
    return [...this.db.collection("payments").values()].sort(
      (left, right) =>
        left.createdAt.localeCompare(right.createdAt) ||
        left.paymentId.localeCompare(right.paymentId)
    );
  }
}
