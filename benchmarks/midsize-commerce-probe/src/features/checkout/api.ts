import type {
  Order,
  OrderListResponse,
  PayOrderRequest,
  PayOrderResponse,
} from "../../../shared/domain-types.js";
import { apiGet, apiPost } from "../../shared/api-client.js";

export async function fetchOrders(): Promise<Order[]> {
  const payload = await apiGet<OrderListResponse>("/api/orders");
  return payload.orders;
}

export function fetchOrder(orderId: string): Promise<Order> {
  return apiGet<Order>(`/api/orders/${encodeURIComponent(orderId)}`);
}

export function payOrder(
  orderId: string,
  request: PayOrderRequest
): Promise<PayOrderResponse> {
  return apiPost<PayOrderResponse>(
    `/api/orders/${encodeURIComponent(orderId)}/pay`,
    request
  );
}
