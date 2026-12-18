import type {
  CreateOrderRequest,
  OrderLine,
  PayOrderRequest,
  PayOrderResponse,
} from "../../../shared/domain-types.js";
import { DomainError } from "../../../shared/http.js";

/** Request validation and response projection for the checkout HTTP surface. */

function asRecord(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new DomainError("INVALID_REQUEST", `${label} must be a JSON object.`, 400);
  }
  return value as Record<string, unknown>;
}

function requireText(value: unknown, field: string, maxLength: number): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new DomainError("INVALID_REQUEST", `${field} must be a non-empty string.`, 400);
  }
  if (value.length > maxLength) {
    throw new DomainError("INVALID_REQUEST", `${field} must be at most ${maxLength} characters.`, 400);
  }
  return value.trim();
}

function requirePositiveInteger(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) {
    throw new DomainError("INVALID_REQUEST", `${field} must be a positive integer.`, 400);
  }
  return value;
}

function requireNonNegativeInteger(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw new DomainError("INVALID_REQUEST", `${field} must be a non-negative integer.`, 400);
  }
  return value;
}

function parseOrderLine(value: unknown, index: number): OrderLine {
  const record = asRecord(value, `lines[${index}]`);
  return {
    sku: requireText(record.sku, `lines[${index}].sku`, 64),
    quantity: requirePositiveInteger(record.quantity, `lines[${index}].quantity`),
    unitPriceCents: requireNonNegativeInteger(
      record.unitPriceCents,
      `lines[${index}].unitPriceCents`
    ),
  };
}

export function parseCreateOrderRequest(body: unknown): CreateOrderRequest {
  const record = asRecord(body, "Request body");
  const customerName = requireText(record.customerName, "customerName", 120);
  if (!Array.isArray(record.lines) || record.lines.length === 0) {
    throw new DomainError("INVALID_REQUEST", "lines must be a non-empty array.", 400);
  }
  if (record.lines.length > 20) {
    throw new DomainError("INVALID_REQUEST", "An order can contain at most 20 lines.", 400);
  }
  const lines = record.lines.map((line, index) => parseOrderLine(line, index));
  const seen = new Set<string>();
  for (const line of lines) {
    if (seen.has(line.sku)) {
      throw new DomainError("INVALID_REQUEST", `Duplicate SKU on order: ${line.sku}.`, 400);
    }
    seen.add(line.sku);
  }
  const orderId =
    record.orderId === undefined
      ? undefined
      : requireText(record.orderId, "orderId", 64);
  return { ...(orderId === undefined ? {} : { orderId }), customerName, lines };
}

export function parsePayOrderRequest(body: unknown): PayOrderRequest {
  const record = asRecord(body, "Request body");
  const idempotencyKey = requireText(record.idempotencyKey, "idempotencyKey", 128);
  if (record.amountCents === undefined) {
    return { idempotencyKey };
  }
  return {
    idempotencyKey,
    amountCents: requireNonNegativeInteger(record.amountCents, "amountCents"),
  };
}

/**
 * Explicit HTTP projection of the service result. Fields are copied one by one
 * so the wire contract stays visible here even when the service gains internal
 * data that must not leak to clients.
 */
export function toPayOrderResponse(result: PayOrderResponse): PayOrderResponse {
  return {
    paymentId: result.paymentId,
    orderId: result.orderId,
    status: result.status,
    amountCents: result.amountCents,
    remainingStock: result.remainingStock,
    stockBySku: { ...result.stockBySku },
    replayed: result.replayed,
  };
}
