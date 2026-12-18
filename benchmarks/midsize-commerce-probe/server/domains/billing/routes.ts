import { jsonResponse } from "../../../shared/http.js";
import type { RouteDefinition } from "../../router.js";
import {
  parseIssueInvoiceRequest,
  toInvoiceResponse,
  toIssueInvoiceResponse,
} from "./schemas.js";
import type { BillingService } from "./service.js";

export function createBillingRoutes(billing: BillingService): RouteDefinition[] {
  return [
    {
      method: "GET",
      path: "/api/invoices",
      handler: () => jsonResponse({ invoices: billing.listInvoices() }),
    },
    {
      method: "POST",
      path: "/api/invoices",
      handler: ({ body }) => {
        const request = parseIssueInvoiceRequest(body);
        const result = billing.issueInvoice(request.orderId);
        return jsonResponse(toIssueInvoiceResponse(result), result.replayed ? 200 : 201);
      },
    },
    {
      method: "GET",
      path: "/api/invoices/:invoiceId",
      handler: ({ params }) =>
        jsonResponse(toInvoiceResponse(billing.getInvoice(params.invoiceId ?? ""))),
    },
  ];
}
