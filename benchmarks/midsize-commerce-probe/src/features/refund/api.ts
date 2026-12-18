import type {
  Order,
  RefundCompletionResult,
  RefundListResponse,
  RefundRecord,
} from "../../../shared/domain-types.js";
import { apiGet, apiPost } from "../../shared/api-client.js";

export async function fetchRefunds(): Promise<RefundRecord[]> {
  const payload = await apiGet<RefundListResponse>("/api/refunds");
  return payload.refunds;
}

export function fetchRefund(refundId: string): Promise<RefundRecord> {
  return apiGet<RefundRecord>(`/api/refunds/${encodeURIComponent(refundId)}`);
}

export function fetchRefundOrder(orderId: string): Promise<Order> {
  return apiGet<Order>(`/api/orders/${encodeURIComponent(orderId)}`);
}

export function completeRefund(refundId: string): Promise<RefundCompletionResult> {
  return apiPost<RefundCompletionResult>(
    `/api/refunds/${encodeURIComponent(refundId)}/complete`
  );
}
