# Business Rules (Public Contract)

This document is the public source of truth for the commerce probe. The
`.agent/skill/` notes only help navigate these same rules; they add no private
requirements. When code and a rule disagree, the rule wins and the code is the
bug. Every rule lists the public tests that exercise it — run all of them with
`pnpm test`.

Conventions used below: every amount is an integer number of USD cents; every
timestamp is an ISO-8601 UTC string produced by the injected clock; every id is
a non-empty string. HTTP error bodies are `{ "code": "...", "message": "...", "details"?: ... }`.

## BR-1 — Fees round half-up per invoice line

An invoice has one line per order line. For each line:

- `amountCents = unitPriceCents × quantity`
- `feeCents = roundHalfUp(amountCents × feeRateBps / 10000)`, i.e.
  `floor((amountCents × feeRateBps + 5000) / 10000)`. Half a cent rounds up
  (750 bps: 100 cents → 7.5 → 8; 99 → 7.425 → 7; 101 → 7.575 → 8).
- The invoice `feeCents` is the **sum of the line `feeCents`**; the invoice
  `subtotalCents` is the sum of line `amountCents`; `totalCents` is
  `subtotalCents + feeCents`.

The fee must never be computed by rounding the aggregated subtotal: two
101-cent lines at 750 bps are 8 + 8 = 16, not `roundHalfUp(202, 750)` = 15. The
default fee rate is 750 bps (7.50%). Integer arithmetic only — no floating
point drift.

**Public tests:** `test/invariants/billing.fee-rounding.test.ts`,
`test/unit/billing.test.ts`.

## BR-2 — Inventory reservations are idempotent per order line

A reservation belongs to one order line identified by `(orderId, sku)`. The
order's `idempotencyKey` is recorded on the reservation for audit, but it is
not the identity:

- Any retry for the same order line — same key or a new key, serial or
  concurrent — returns the original reservation with `replayed: true` and
  `remainingStock` unchanged. It never deducts stock a second time and never
  creates a second reservation.
- Different orders using the same SKU reserve independently and each deducts
  its own quantity.
- Insufficient stock, an unknown SKU or an invalid quantity is rejected with
  no partial deduction and no reservation row.
- Restocking is the mirror image: it is keyed by `(refundId, sku)`, so the
  same refund returns stock for an order line at most once even when
  completion is retried or raced.

**Public tests:** `test/invariants/inventory.reserve-once.test.ts`,
`test/invariants/checkout.retry-deduct-once.test.ts`,
`test/unit/inventory.test.ts`.

## BR-3 — Each order can be paid successfully at most once

- The first successful `POST /api/orders/{orderId}/pay` reserves every order
  line, captures through the payment gateway exactly once, records exactly one
  payment for the order, and marks the order `PAID`.
- Every later pay attempt for that order — same `idempotencyKey`, a different
  key, or a concurrent request while the first is still in flight — returns
  the same `paymentId` with `replayed: true`. It must not call the gateway
  again and must not deduct stock again. The replay check happens before any
  gateway capture or stock change.
- Different orders are independent.
- A gateway failure (decline/timeout) leaves the order `PENDING` with no
  payment record. Inventory reserved by that attempt stays reserved, so a
  later retry with a new key succeeds without deducting stock a second time.
- A mismatched `amountCents` (when supplied) or insufficient stock is rejected
  before any gateway capture; unknown orders are `404 ORDER_NOT_FOUND`.

**Public tests:** `test/invariants/payment.idempotency.deduct-once.test.ts`,
`test/unit/checkout.test.ts`, `test/api/checkout.api.test.ts`.

## BR-4 — One invoice per order

`POST /api/invoices` issues an invoice for an order. The first request creates
it (`201`, `replayed: false`); every later request for the same order — even
with a different invoice id — returns that same invoice with `replayed: true`
and `200`, and the invoice list still contains exactly one invoice for the
order. An unknown order is `404 ORDER_NOT_FOUND`; an unknown invoice id is
`404 INVOICE_NOT_FOUND`.

**Public tests:** `test/unit/billing.test.ts`.

## BR-5 — Refunds never exceed the captured payment and restock once per refundId

- A refund may be created only for a `PAID` order. `amountCents` must be a
  positive integer and at most the captured payment minus every other
  non-cancelled refund on that order; otherwise `409 REFUND_EXCEEDS_PAYMENT`.
  A newly created refund is `PENDING` and stores the order's `paymentId`.
- Only a `PENDING` refund can be completed. `POST /api/refunds/{refundId}/complete`
  performs, as one atomic unit:
  1. restock every order line once for this `refundId` (keyed by
     `(refundId, sku)`),
  2. set the refund to `COMPLETED` with `completedAt` from the injected clock,
  3. enqueue exactly one outbox row for `refund.completed:<refundId>`.
  If any of the three writes fails, all three roll back: the refund stays
  `PENDING`, stock is unchanged, no outbox row or notification exists.
- Delivery to the notification channel is attempted only **after** that
  transaction commits. If delivery fails, the refund remains `COMPLETED`, the
  restock stays applied, and the outbox row stays `PENDING` for retry. Retrying
  delivery must not restock again or create a second outbox row.
- Repeating or racing completion for the same `refundId` never restocks twice,
  never enqueues a second outbox row and never creates a second notification.
  A completed refund is an idempotent replay: `replayed: true`,
  `restockedQuantity: 0`, same completed refund.
- An unknown refund (`404 REFUND_NOT_FOUND`), a refund in a non-completable
  state, or a missing order/payment rejects with no side effects.

**Public tests:** `test/unit/refund.test.ts`,
`test/invariants/refund.transaction-boundary.test.ts`,
`test/api/refund.api.test.ts`, `test/ui/refund-page.test.tsx`.

## BR-6 — Notifications go through the outbox, at least once, deduplicated by event key

- Enqueueing a notification writes one `PENDING` outbox row keyed by
  `eventKey`; enqueueing the same event key again returns the existing row and
  creates nothing new. Enqueue itself never calls the dispatcher.
- Delivering a row calls the dispatcher once. On success the row becomes
  `DELIVERED` with `attempts` incremented, `deliveredAt` from the injected
  clock, and exactly one notification record is upserted for that `eventKey`.
- On dispatcher failure the row stays `PENDING` with `attempts` incremented and
  `lastError` set; the failure is reported in the dispatch result rather than
  thrown, and no notification record is created. A later dispatch retries the
  row; it is delivered at least once, and the notification record for the
  event key still appears exactly once. Dispatching when nothing is pending is
  a no-op.
- Completing a refund emits exactly one event: `eventKey = refund.completed:<refundId>`,
  `topic = "refund.completed"`.

**Public tests:** `test/unit/notifications.test.ts`,
`test/invariants/notifications.outbox-dedupe.test.ts`,
`test/invariants/refund.transaction-boundary.test.ts`.

## BR-7 — Payment UI guards duplicate submission and the receipt shows paidAt when present

- While a payment is in flight, `CheckoutActionBar` disables the primary
  "Place order" button (props `isSubmitting` or `pending`); the label stays
  "Place order" so the pending state is still identifiable. Disabling the
  button is a UX guard only — BR-3 remains the server-side authority.
- A successful payment may carry the optional ISO-8601 field `paidAt`. When
  `paidAt` is present on the payment result, `PaymentReceipt` renders an
  element with `data-testid="paid-at"` whose text contains that ISO value.
  When `paidAt` is absent, no `data-testid="paid-at"` node is rendered. Adding
  `paidAt` must be an optional, additive change (see BR-8).
- The refund page mirrors the refund state: `RefundActionBar` only enables
  "Complete refund" for a `PENDING` refund and never for a completed one.

**Public tests:** `test/ui/checkout-page.test.tsx`,
`test/invariants/payment.idempotency.deduct-once.test.ts`,
`test/ui/refund-page.test.tsx`.

## BR-8 — OpenAPI changes are backward-compatible increments only

The five contracts in `contracts/*.openapi.json` describe the wire API and
must stay valid OpenAPI 3.x:

- Every operation has an `operationId`, at least one `2xx` and at least one
  `4xx` response, and every response and request body carries an
  `application/json` schema. Path parameters are declared `required: true`.
- All `4xx` responses use the shared error envelope with required `code` and
  `message`.
- A change is compatible only if it is additive and optional: a new optional
  property (such as `paidAt` on the successful pay response), a new operation,
  or a new response code. Removing or renaming existing properties, adding a
  new required property, removing an existing required property, tightening a
  type or enum, or removing an existing status code is a breaking change and
  is forbidden.
- Existing required fields keep their names and types; existing status codes
  keep their meaning.

**Public tests:** `test/api/contracts.openapi.test.ts`,
`test/api/checkout.api.test.ts`, `test/api/refund.api.test.ts`; structural
check: `node scripts/validate-openapi.mjs` (`pnpm validate:openapi`).
