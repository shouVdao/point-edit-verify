import type {
  DispatchOutboxResponse,
  NotificationListResponse,
  NotificationRecord,
  OutboxListResponse,
  OutboxMessage,
  OutboxStatus,
} from "../../../shared/domain-types.js";
import { apiGet, apiPost } from "../../shared/api-client.js";

export async function fetchNotifications(): Promise<NotificationRecord[]> {
  const payload = await apiGet<NotificationListResponse>("/api/notifications");
  return payload.notifications;
}

export async function fetchOutbox(status?: OutboxStatus): Promise<OutboxMessage[]> {
  const query = status === undefined ? "" : `?status=${encodeURIComponent(status)}`;
  const payload = await apiGet<OutboxListResponse>(`/api/notifications/outbox${query}`);
  return payload.messages;
}

export function dispatchPendingNotifications(): Promise<DispatchOutboxResponse> {
  return apiPost<DispatchOutboxResponse>("/api/notifications/dispatch");
}
