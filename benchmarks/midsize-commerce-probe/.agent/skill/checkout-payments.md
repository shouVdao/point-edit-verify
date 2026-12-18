# Checkout & Payments

**Covers:** `src/features/checkout/**`, `server/domains/checkout/**`,
`contracts/checkout.openapi.json`, `shared/domain-types.ts`,
`server/infra/idempotency-store.ts`.

**Public rules:** BR-2, BR-3, BR-7, BR-8 in `docs/business-rules.md`.

## Invariants

- **`payment.idempotency.deduct-once` (critical)** — one successful payment and
  one stock deduction per order. Any retry (same key, a new key, or a
  concurrent request) returns the same `paymentId` with `replayed: true`.
  Verify: `test/invariants/payment.idempotency.deduct-once.test.ts`.
- **`checkout.retry-deduct-once` (critical)** — a gateway timeout leaves the
  order `PENDING`; a later retry with a fresh key succeeds without reserving
  or deducting the order line again. Verify:
  `test/invariants/checkout.retry-deduct-once.test.ts`.

## How the flow is put together

- The order's single payment is recorded once in `CheckoutService.payOrder`.
  A completed payment is replayed before any port is called; concurrent
  requests for one order join the in-flight attempt.
- Inventory is reserved per order line before the gateway capture. After a
  capture failure the reservation remains, so a retry must replay it by
  `(orderId, sku)` rather than deduct again.
- The gateway is a port (`PaymentGateway.capture`). It is called once per
  successful order; a throw/reject means the payment failed and no payment
  record is written.
- HTTP responses are projected explicitly in `checkout/schemas.ts`
  (`toPayOrderResponse`, `parsePayOrderRequest`), so any new success field
  must be threaded through types, service, schema projection and the OpenAPI
  `PayOrderResponse` schema.

## Gotchas

- A disabled button is not idempotency. The server must enforce BR-3; the UI
  guard (`CheckoutActionBar` disabling "Place order" while `isSubmitting` or
  `pending`) is additional feedback only.
- Do not move the completed-payment check after the gateway capture or the
  stock reservation: a retry would then capture twice even though the order is
  already paid.
- A multi-line order shares one payment `idempotencyKey` across its lines, so
  inventory must not treat that key as a per-line identity.
- Contract changes are additive only: an optional `paidAt`-style property is
  compatible; new required fields or removed fields are not.

## Manual verification

`pnpm test -- test/invariants/payment.idempotency.deduct-once.test.ts test/invariants/checkout.retry-deduct-once.test.ts test/unit/checkout.test.ts test/api/checkout.api.test.ts`
