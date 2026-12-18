import type {
  InventoryItem,
  InventoryItemResponse,
  ReservationRecord,
  ReserveInventoryRequest,
  RestockInventoryRequest,
} from "../../../shared/domain-types.js";
import { DomainError } from "../../../shared/http.js";

function asRecord(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new DomainError("INVALID_REQUEST", `${label} must be a JSON object.`, 400);
  }
  return value as Record<string, unknown>;
}

function requireText(value: unknown, field: string, maxLength = 128): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new DomainError("INVALID_REQUEST", `${field} must be a non-empty string.`, 400);
  }
  if (value.length > maxLength) {
    throw new DomainError("INVALID_REQUEST", `${field} must be at most ${maxLength} characters.`, 400);
  }
  return value.trim();
}

function requireInteger(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isInteger(value)) {
    throw new DomainError("INVALID_REQUEST", `${field} must be an integer.`, 400);
  }
  return value;
}

export function parseReserveInventoryRequest(body: unknown): ReserveInventoryRequest {
  const record = asRecord(body, "Request body");
  return {
    orderId: requireText(record.orderId, "orderId", 64),
    sku: requireText(record.sku, "sku", 64),
    quantity: requireInteger(record.quantity, "quantity"),
    idempotencyKey: requireText(record.idempotencyKey, "idempotencyKey", 128),
  };
}

export function parseRestockInventoryRequest(body: unknown): RestockInventoryRequest {
  const record = asRecord(body, "Request body");
  return {
    refundId: requireText(record.refundId, "refundId", 64),
    orderId: requireText(record.orderId, "orderId", 64),
    sku: requireText(record.sku, "sku", 64),
    quantity: requireInteger(record.quantity, "quantity"),
  };
}

/** Explicit projection of an inventory item plus the reservations for that SKU. */
export function toInventoryItemResponse(
  item: InventoryItem,
  reservations: readonly ReservationRecord[]
): InventoryItemResponse {
  return {
    sku: item.sku,
    name: item.name,
    stock: item.stock,
    reservations: reservations.map((reservation) => ({ ...reservation })),
  };
}
