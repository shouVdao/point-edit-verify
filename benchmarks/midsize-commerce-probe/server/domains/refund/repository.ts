import type { RefundRecord } from "../../../shared/domain-types.js";
import type { InMemoryDb } from "../../infra/in-memory-db.js";

export class RefundRepository {
  constructor(private readonly db: InMemoryDb) {}

  save(refund: RefundRecord): void {
    this.db.collection("refunds").set(refund.refundId, refund);
  }

  find(refundId: string): RefundRecord | undefined {
    return this.db.collection("refunds").get(refundId);
  }

  list(): RefundRecord[] {
    return [...this.db.collection("refunds").values()].sort(
      (left, right) =>
        left.requestedAt.localeCompare(right.requestedAt) ||
        left.refundId.localeCompare(right.refundId)
    );
  }

  listForOrder(orderId: string): RefundRecord[] {
    return this.list().filter((refund) => refund.orderId === orderId);
  }
}
