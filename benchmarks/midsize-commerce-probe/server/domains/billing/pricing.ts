import type { Cents, InvoiceLine } from "../../../shared/domain-types.js";
import { DomainError } from "../../../shared/http.js";

export const BPS_DENOMINATOR = 10_000;
/** Default platform fee: 7.50% of each invoice line. */
export const DEFAULT_FEE_RATE_BPS = 750;

export function assertValidFeeRateBps(rateBps: number): void {
  if (!Number.isInteger(rateBps) || rateBps < 0 || rateBps > BPS_DENOMINATOR) {
    throw new DomainError(
      "INVALID_FEE_RATE",
      `feeRateBps must be an integer between 0 and ${BPS_DENOMINATOR}.`,
      400
    );
  }
}

/**
 * Half-up rounding of `amountCents * rateBps / 10000` to whole cents using
 * integer arithmetic only (no floating point drift).
 *
 * Examples at 750 bps: 100 -> 7.5 -> 8; 101 -> 7.575 -> 8; 99 -> 7.425 -> 7.
 */
export function roundHalfUp(amountCents: Cents, rateBps: number): Cents {
  if (!Number.isInteger(amountCents) || amountCents < 0) {
    throw new RangeError("amountCents must be a non-negative integer.");
  }
  assertValidFeeRateBps(rateBps);
  return Math.floor((amountCents * rateBps + BPS_DENOMINATOR / 2) / BPS_DENOMINATOR);
}

export interface PricedLineInput {
  sku: string;
  description: string;
  quantity: number;
  unitPriceCents: Cents;
}

export interface InvoiceTotals {
  lines: InvoiceLine[];
  subtotalCents: Cents;
  feeCents: Cents;
  totalCents: Cents;
}

/**
 * Prices an invoice line by line: each line's fee is rounded half-up on that
 * line's extended amount, then line fees are summed. The fee is never computed
 * from the aggregated subtotal because that changes the rounded result (for
 * example two 101-cent lines at 750 bps: per line 8 + 8 = 16, aggregate 15).
 */
export function priceInvoiceLines(
  inputs: readonly PricedLineInput[],
  feeRateBps: number = DEFAULT_FEE_RATE_BPS
): InvoiceTotals {
  assertValidFeeRateBps(feeRateBps);
  const lines: InvoiceLine[] = inputs.map((input) => {
    const amountCents = input.quantity * input.unitPriceCents;
    return {
      sku: input.sku,
      description: input.description,
      quantity: input.quantity,
      unitPriceCents: input.unitPriceCents,
      amountCents,
      feeRateBps,
      feeCents: roundHalfUp(amountCents, feeRateBps),
    };
  });
  const subtotalCents = lines.reduce((total, line) => total + line.amountCents, 0);
  const feeCents = lines.reduce((total, line) => total + line.feeCents, 0);
  return { lines, subtotalCents, feeCents, totalCents: subtotalCents + feeCents };
}
