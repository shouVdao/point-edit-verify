# Inventory Reservations

**Covers:** `src/features/inventory/**`, `server/domains/inventory/**`,
`contracts/inventory.openapi.json`, `shared/domain-types.ts`.

**Public rules:** BR-2, BR-5 (restock side), BR-8 in `docs/business-rules.md`.

## Invariant

- **`inventory.reserve-once` (critical)** — reserving one order line is
  idempotent per `(orderId, sku)`: a replay returns the original reservation
  and the same `remainingStock`; different orders on one SKU are independent;
  a rejected reservation leaves stock and reservations untouched. Verify:
  `test/invariants/inventory.reserve-once.test.ts`.

## Reservation model

- `InventoryService.reserve(input)` is synchronous. It records
  `ReservationRecord { reservationId, orderId, sku, quantity, idempotencyKey,
  status, createdAt }` and deducts `quantity` from `InventoryItem.stock` only
  when a new reservation is created.
- The durable identity of a reservation is the order line `(orderId, sku)`.
  `idempotencyKey` is stored for audit and replay reporting, but a payment
  retry may carry a different key for the same order line; that must still
  replay the original reservation.
- Restocking is the inverse movement and is keyed by `(refundId, sku)`: the
  same refund adds the order line back to stock at most once. A restock also
  marks the matching reservation `RESTOCKED`.
- Validation: positive integer quantity within `RESERVATION_POLICY`, known
  SKU, enough on-hand stock (`allowBackorder` is false). Failures throw
  `DomainError` (`INVALID_QUANTITY`, `SKU_NOT_FOUND`, `INSUFFICIENT_STOCK`)
  before mutating anything.

## Gotchas

- Deduplicating only by `idempotencyKey` lets a new-key retry deduct the same
  order line a second time (and can drive stock negative when the first
  deduction left too little).
- Deduplicating only by `idempotencyKey` also breaks multi-line orders: after
  the first line reserves with the shared payment key, later lines would be
  mistaken for replays.
- A failed stock check must not leave a reservation or a partial deduction
  behind; check first, then update stock and save the reservation together.
- Restocking twice for one refund silently inflates stock; `(refundId, sku)`
  is the identity, not the call count.

## Manual verification

`pnpm test -- test/invariants/inventory.reserve-once.test.ts test/unit/inventory.test.ts`
