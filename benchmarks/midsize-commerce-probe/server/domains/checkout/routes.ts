import { jsonResponse } from "../../../shared/http.js";
import type { RouteDefinition } from "../../router.js";
import { parseCreateOrderRequest, parsePayOrderRequest, toPayOrderResponse } from "./schemas.js";
import type { CheckoutService } from "./service.js";

export function createCheckoutRoutes(checkout: CheckoutService): RouteDefinition[] {
  return [
    {
      method: "GET",
      path: "/api/orders",
      handler: () => jsonResponse({ orders: checkout.listOrders() }),
    },
    {
      method: "POST",
      path: "/api/orders",
      handler: ({ body }) => {
        const order = checkout.createOrder(parseCreateOrderRequest(body));
        return jsonResponse(order, 201);
      },
    },
    {
      method: "GET",
      path: "/api/orders/:orderId",
      handler: ({ params }) => jsonResponse(checkout.getOrder(params.orderId ?? "")),
    },
    {
      method: "POST",
      path: "/api/orders/:orderId/pay",
      handler: async ({ params, body }) => {
        const orderId = params.orderId ?? "";
        const request = parsePayOrderRequest(body);
        const result = await checkout.payOrder(orderId, request);
        return jsonResponse(toPayOrderResponse(result), 200);
      },
    },
  ];
}
