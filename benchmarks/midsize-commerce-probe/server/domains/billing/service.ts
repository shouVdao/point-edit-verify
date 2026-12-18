import type {
  Invoice,
  IssueInvoiceResponse,
} from "../../../shared/domain-types.js";
import { DomainError } from "../../../shared/http.js";
import type { IdGenerator } from "../../../shared/ids.js";
import type { Clock } from "../../infra/clock.js";
import type { OrderRepository } from "../checkout/repository.js";
import { DEFAULT_FEE_RATE_BPS, priceInvoiceLines } from "./pricing.js";
import type { BillingRepository } from "./repository.js";

export interface BillingServiceDeps {
  invoices: BillingRepository;
  orders: OrderRepository;
  clock: Clock;
  ids: IdGenerator;
}

/**
 * Invoice issuance. There is at most one invoice per order: the first request
 * issues it, every later request replays that same invoice (BR-4).
 */
export class BillingService {
  constructor(private readonly deps: BillingServiceDeps) {}

  issueInvoice(orderId: string): IssueInvoiceResponse {
    if (typeof orderId !== "string" || orderId.trim().length === 0) {
      throw new DomainError("INVALID_REQUEST", "orderId must be a non-empty string.", 400);
    }
    const normalizedOrderId = orderId.trim();
    const existing = this.deps.invoices.findByOrderId(normalizedOrderId);
    if (existing) {
      return { invoice: existing, replayed: true };
    }
    const order = this.deps.orders.find(normalizedOrderId);
    if (!order) {
      throw new DomainError("ORDER_NOT_FOUND", `Order ${normalizedOrderId} was not found.`, 404);
    }
    const totals = priceInvoiceLines(
      order.lines.map((line) => ({
        sku: line.sku,
        description: `${line.sku} x ${line.quantity}`,
        quantity: line.quantity,
        unitPriceCents: line.unitPriceCents,
      })),
      DEFAULT_FEE_RATE_BPS
    );
    const invoice: Invoice = {
      invoiceId: this.deps.ids.next("invoice"),
      orderId: order.orderId,
      customerName: order.customerName,
      currency: "USD",
      lines: totals.lines,
      subtotalCents: totals.subtotalCents,
      feeCents: totals.feeCents,
      totalCents: totals.totalCents,
      status: "ISSUED",
      issuedAt: this.deps.clock.now().toISOString(),
    };
    this.deps.invoices.save(invoice);
    return { invoice, replayed: false };
  }

  getInvoice(invoiceId: string): Invoice {
    const invoice = this.deps.invoices.find(invoiceId);
    if (!invoice) {
      throw new DomainError("INVOICE_NOT_FOUND", `Invoice ${invoiceId} was not found.`, 404);
    }
    return invoice;
  }

  listInvoices(): Invoice[] {
    return this.deps.invoices.list();
  }
}
