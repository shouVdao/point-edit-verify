import type { Invoice } from "../../../shared/domain-types.js";
import type { InMemoryDb } from "../../infra/in-memory-db.js";

export class BillingRepository {
  constructor(private readonly db: InMemoryDb) {}

  save(invoice: Invoice): void {
    this.db.collection("invoices").set(invoice.invoiceId, invoice);
  }

  find(invoiceId: string): Invoice | undefined {
    return this.db.collection("invoices").get(invoiceId);
  }

  findByOrderId(orderId: string): Invoice | undefined {
    for (const invoice of this.db.collection("invoices").values()) {
      if (invoice.orderId === orderId) {
        return invoice;
      }
    }
    return undefined;
  }

  list(): Invoice[] {
    return [...this.db.collection("invoices").values()].sort(
      (left, right) =>
        left.issuedAt.localeCompare(right.issuedAt) ||
        left.invoiceId.localeCompare(right.invoiceId)
    );
  }
}
