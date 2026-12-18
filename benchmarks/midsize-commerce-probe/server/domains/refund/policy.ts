import type { RefundRecord } from "../../../shared/domain-types.js";
import { DomainError } from "../../../shared/http.js";

/**
 * A refund can never exceed what is left of the captured payment after other
 * pending or completed refunds on the same order.
 */
export function assertRefundAmount(
  amountCents: number,
  paidCents: number,
  alreadyRefundedCents: number
): void {
  if (typeof amountCents !== "number" || !Number.isInteger(amountCents) || amountCents <= 0) {
    throw new DomainError(
      "INVALID_REFUND_AMOUNT",
      "amountCents must be a positive integer.",
      400
    );
  }
  const refundableCents = paidCents - alreadyRefundedCents;
  if (amountCents > refundableCents) {
    throw new DomainError(
      "REFUND_EXCEEDS_PAYMENT",
      `Refund amount ${amountCents} exceeds the remaining refundable amount ${Math.max(0, refundableCents)}.`,
      409,
      { paidCents, alreadyRefundedCents }
    );
  }
}

/** Only a PENDING refund may be completed; COMPLETED is an idempotent replay. */
export function isCompletable(refund: RefundRecord): boolean {
  return refund.status === "PENDING";
}

export function assertCompletable(refund: RefundRecord): void {
  if (!isCompletable(refund)) {
    throw new DomainError(
      "INVALID_REFUND_STATE",
      `Refund ${refund.refundId} is ${refund.status} and cannot be completed.`,
      409,
      { status: refund.status }
    );
  }
}
