import { jsonResponse } from "../../../shared/http.js";
import type { RouteDefinition } from "../../router.js";
import {
  parseReserveInventoryRequest,
  parseRestockInventoryRequest,
  toInventoryItemResponse,
} from "./schemas.js";
import type { InventoryService } from "./service.js";

export function createInventoryRoutes(inventory: InventoryService): RouteDefinition[] {
  return [
    {
      method: "GET",
      path: "/api/inventory",
      handler: () => jsonResponse({ items: inventory.listItems() }),
    },
    {
      method: "GET",
      path: "/api/inventory/:sku",
      handler: ({ params }) => {
        const item = inventory.getItem(params.sku ?? "");
        const reservations = inventory
          .listReservations()
          .filter((reservation) => reservation.sku === item.sku);
        return jsonResponse(toInventoryItemResponse(item, reservations));
      },
    },
    {
      method: "POST",
      path: "/api/inventory/reservations",
      handler: ({ body }) => {
        const result = inventory.reserve(parseReserveInventoryRequest(body));
        return jsonResponse(result, result.replayed ? 200 : 201);
      },
    },
    {
      method: "POST",
      path: "/api/inventory/restocks",
      handler: ({ body }) => {
        const result = inventory.restock(parseRestockInventoryRequest(body));
        return jsonResponse(result, result.replayed ? 200 : 201);
      },
    },
  ];
}
