import { jsonResponse } from "../../../shared/http.js";
import type { RouteDefinition } from "../../router.js";
import {
  parseOutboxStatusQuery,
  toDispatchOutboxResponse,
  toNotificationListResponse,
  toOutboxListResponse,
} from "./schemas.js";
import type { NotificationsService } from "./service.js";

export function createNotificationsRoutes(
  notifications: NotificationsService
): RouteDefinition[] {
  return [
    {
      method: "GET",
      path: "/api/notifications",
      handler: () =>
        jsonResponse(toNotificationListResponse(notifications.listNotifications())),
    },
    {
      method: "GET",
      path: "/api/notifications/outbox",
      handler: ({ query }) => {
        const status = parseOutboxStatusQuery(query.get("status"));
        return jsonResponse(
          toOutboxListResponse(notifications.listOutbox(status ? { status } : undefined))
        );
      },
    },
    {
      method: "POST",
      path: "/api/notifications/dispatch",
      handler: async () =>
        jsonResponse(toDispatchOutboxResponse(await notifications.dispatchPending())),
    },
  ];
}
