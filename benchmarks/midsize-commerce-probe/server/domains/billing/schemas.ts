import type {
  Invoice,
  IssueInvoiceRequest,
  IssueInvoiceResponse,
} from "../../../shared/domain-types.js";
import { DomainError } from "../../../shared/http.js";

function asRecord(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new DomainError("INVALID_REQUEST", `${label} must be a JSON object.`, 400);
  }
  return value as Record<string, unknown>;
}

export function parseIssueInvoiceRequest(body: unknown): IssueInvoiceRequest {
  const record = asRecord(body, "Request body");
  if (typeof record.orderId !== "string" || record.orderId.trim().length === 0) {
    throw new DomainError("INVALID_REQUEST", "orderId must be a non-empty string.", 400);
  }
  if (record.orderId.length > 64) {
    throw new DomainError("INVALID_REQUEST", "orderId must be at most 64 characters.", 400);
  }
  return { orderId: record.orderId.trim() };
}

/** Explicit HTTP projection: integer-cent fields and line breakdown are copied. */
export function toInvoiceResponse(invoice: Invoice): Invoice {
  return {
    invoiceId: invoice.invoiceId,
    orderId: invoice.orderId,
    customerName: invoice.customerName,
    currency: invoice.currency,
    lines: invoice.lines.map((line) => ({
      sku: line.sku,
      description: line.description,
      quantity: line.quantity,
      unitPriceCents: line.unitPriceCents,
      amountCents: line.amountCents,
      feeRateBps: line.feeRateBps,
      feeCents: line.feeCents,
    })),
    subtotalCents: invoice.subtotalCents,
    feeCents: invoice.feeCents,
    totalCents: invoice.totalCents,
    status: invoice.status,
    issuedAt: invoice.issuedAt,
  };
}

export function toIssueInvoiceResponse(result: IssueInvoiceResponse): IssueInvoiceResponse {
  return { invoice: toInvoiceResponse(result.invoice), replayed: result.replayed };
}
