import { DomainError } from "../../../shared/http.js";

/** Limits applied to every reservation or restock line. */
export const RESERVATION_POLICY = {
  maxQuantityPerMovement: 1000,
  allowBackorder: false,
} as const;

export function assertReservableQuantity(quantity: unknown): asserts quantity is number {
  if (typeof quantity !== "number" || !Number.isInteger(quantity) || quantity <= 0) {
    throw new DomainError("INVALID_QUANTITY", "quantity must be a positive integer.", 400);
  }
  if (quantity > RESERVATION_POLICY.maxQuantityPerMovement) {
    throw new DomainError(
      "INVALID_QUANTITY",
      `quantity must be at most ${RESERVATION_POLICY.maxQuantityPerMovement}.`,
      400
    );
  }
}

/** A reservation can only succeed when enough on-hand stock exists. */
export function canReserve(availableStock: number, quantity: number): boolean {
  return RESERVATION_POLICY.allowBackorder ? quantity > 0 : availableStock >= quantity;
}

/** Stable identity of one order line's reservation: `(orderId, sku)`. */
export function reservationIdentity(orderId: string, sku: string): string {
  return `${orderId}::${sku}`;
}
