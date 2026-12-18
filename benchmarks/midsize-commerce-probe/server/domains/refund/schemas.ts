import type {
  CreateRefundRequest,
  RefundCompletionResult,
  RefundRecord,
} from "../../../shared/domain-types.js";
import { DomainError } from "../../../shared/http.js";

function asRecord(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new DomainError("INVALID_REQUEST", `${label} must be a JSON object.`, 400);
  }
  return value as Record<string, unknown>;
}

export function parseCreateRefundRequest(body: unknown): CreateRefundRequest {
  const record = asRecord(body, "Request body");
  if (typeof record.orderId !== "string" || record.orderId.trim().length === 0) {
    throw new DomainError("INVALID_REQUEST", "orderId must be a non-empty string.", 400);
  }
  if (record.orderId.length > 64) {
    throw new DomainError("INVALID_REQUEST", "orderId must be at most 64 characters.", 400);
  }
  if (typeof record.amountCents !== "number" || !Number.isInteger(record.amountCents)) {
    throw new DomainError("INVALID_REQUEST", "amountCents must be an integer.", 400);
  }
  if (record.reason !== undefined && typeof record.reason !== "string") {
    throw new DomainError("INVALID_REQUEST", "reason must be a string when provided.", 400);
  }
  if (typeof record.reason === "string" && record.reason.length > 500) {
    throw new DomainError("INVALID_REQUEST", "reason must be at most 500 characters.", 400);
  }
  return {
    orderId: record.orderId.trim(),
    amountCents: record.amountCents,
    ...(typeof record.reason === "string" ? { reason: record.reason.trim() } : {}),
  };
}

export function toRefundResponse(refund: RefundRecord): RefundRecord {
  return {
    refundId: refund.refundId,
    orderId: refund.orderId,
    paymentId: refund.paymentId,
    amountCents: refund.amountCents,
    reason: refund.reason,
    status: refund.status,
    requestedAt: refund.requestedAt,
    ...(refund.completedAt === undefined ? {} : { completedAt: refund.completedAt }),
  };
}

export function toCompleteRefundResponse(
  result: RefundCompletionResult
): RefundCompletionResult {
  return {
    refund: toRefundResponse(result.refund),
    replayed: result.replayed,
    restockedQuantity: result.restockedQuantity,
    delivered: result.delivered,
    outbox: result.outbox ? { ...result.outbox } : null,
    ...(result.notification ? { notification: result.notification } : {}),
  };
}
