import type {
  Invoice,
  InvoiceListResponse,
  IssueInvoiceResponse,
} from "../../../shared/domain-types.js";
import { apiGet, apiPost } from "../../shared/api-client.js";

export async function fetchInvoices(): Promise<Invoice[]> {
  const payload = await apiGet<InvoiceListResponse>("/api/invoices");
  return payload.invoices;
}

export function fetchInvoice(invoiceId: string): Promise<Invoice> {
  return apiGet<Invoice>(`/api/invoices/${encodeURIComponent(invoiceId)}`);
}

export function issueInvoice(orderId: string): Promise<IssueInvoiceResponse> {
  return apiPost<IssueInvoiceResponse>("/api/invoices", { orderId });
}
