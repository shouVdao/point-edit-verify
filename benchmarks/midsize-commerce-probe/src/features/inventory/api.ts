import type {
  InventoryItem,
  InventoryItemResponse,
  InventoryListResponse,
} from "../../../shared/domain-types.js";
import { apiGet } from "../../shared/api-client.js";

export async function fetchInventory(): Promise<InventoryItem[]> {
  const payload = await apiGet<InventoryListResponse>("/api/inventory");
  return payload.items;
}

export function fetchInventoryItem(sku: string): Promise<InventoryItemResponse> {
  return apiGet<InventoryItemResponse>(`/api/inventory/${encodeURIComponent(sku)}`);
}
