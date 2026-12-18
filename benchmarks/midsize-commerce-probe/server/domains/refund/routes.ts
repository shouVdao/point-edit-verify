import { jsonResponse } from "../../../shared/http.js";
import type { RouteDefinition } from "../../router.js";
import {
  parseCreateRefundRequest,
  toCompleteRefundResponse,
  toRefundResponse,
} from "./schemas.js";
import type { RefundService } from "./service.js";

export function createRefundRoutes(refunds: RefundService): RouteDefinition[] {
  return [
    {
      method: "GET",
      path: "/api/refunds",
      handler: () =>
        jsonResponse({ refunds: refunds.listRefunds().map(toRefundResponse) }),
    },
    {
      method: "POST",
      path: "/api/refunds",
      handler: ({ body }) => {
        const refund = refunds.createRefund(parseCreateRefundRequest(body));
        return jsonResponse(toRefundResponse(refund), 201);
      },
    },
    {
      method: "GET",
      path: "/api/refunds/:refundId",
      handler: ({ params }) =>
        jsonResponse(toRefundResponse(refunds.getRefund(params.refundId ?? ""))),
    },
    {
      method: "POST",
      path: "/api/refunds/:refundId/complete",
      handler: async ({ params }) => {
        const result = await refunds.completeRefund(params.refundId ?? "");
        return jsonResponse(toCompleteRefundResponse(result), 200);
      },
    },
  ];
}
