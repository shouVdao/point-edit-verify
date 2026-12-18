# API Conventions

The HTTP surface is a thin JSON projection of the domain services wired in
`server/app.ts`. All endpoints live under `/api/`, are served by Vite in dev
and preview, and are also reachable through `createHttpServer()` on a real
loopback socket.

## Transport

- JSON request and response bodies, UTF-8, `content-type: application/json; charset=utf-8`.
- Request bodies are validated in each domain's `schemas.ts`; unknown request
  fields are ignored, invalid or missing required fields return
  `400 INVALID_REQUEST`, and malformed JSON returns `400 INVALID_JSON`.
- `GET` and `DELETE` requests carry no body. A `POST` body may be omitted when
  the operation takes no input (for example refund completion or outbox
  dispatch).
- Unknown paths return `404 ROUTE_NOT_FOUND`; a known path with the wrong
  method returns `405 METHOD_NOT_ALLOWED`. Both use the normal JSON error
  envelope.

## Values

- **Money** is always an integer count of USD cents (`amountCents`,
  `unitPriceCents`, `feeCents`, `subtotalCents`, `totalCents`,
  `remainingStock` is units, not money). Never send decimal dollars.
- **Timestamps** are ISO-8601 UTC strings from the injected `Clock`
  (`createdAt`, `issuedAt`, `requestedAt`, `completedAt`, `paidAt` when
  present, `deliveredAt`). Tests inject `fixedClock(...)`.
- **Ids** are opaque non-empty strings produced by the injected `IdGenerator`
  (`ord-…`, `pay-…`, `res-…`, `inv-…`, `rf-…`, `ob-…`, `ntf-…`). Clients must
  not parse them.
- **Quantities** are positive integers; **stock** and **amounts** are
  non-negative integers.

## Errors

All error responses share one shape:

```json
{ "code": "ORDER_NOT_FOUND", "message": "Order ord-1 was not found.", "details": { "optional": "context" } }
```

`code` and `message` are always present; `details` is optional. `DomainError`
(`shared/http.ts`) carries the code and status; the router maps it. Unknown
errors become `500 INTERNAL_ERROR` without leaking stack traces.

| Status | Typical codes |
|---|---|
| 400 | `INVALID_REQUEST`, `INVALID_JSON`, `INVALID_QUANTITY`, `INVALID_REFUND_AMOUNT`, `INVALID_FEE_RATE`, `INVALID_NOTIFICATION`, `INVALID_QUERY` |
| 404 | `ORDER_NOT_FOUND`, `SKU_NOT_FOUND`, `INVOICE_NOT_FOUND`, `REFUND_NOT_FOUND`, `OUTBOX_MESSAGE_NOT_FOUND`, `ROUTE_NOT_FOUND` |
| 405 | `METHOD_NOT_ALLOWED` |
| 409 | `ORDER_ALREADY_EXISTS`, `AMOUNT_MISMATCH`, `INSUFFICIENT_STOCK`, `ORDER_NOT_PAID`, `REFUND_EXCEEDS_PAYMENT`, `INVALID_REFUND_STATE`, `PAYMENT_NOT_FOUND` |
| 502 | `PAYMENT_FAILED` (gateway declined or timed out) |

## Endpoints

### Checkout — `contracts/checkout.openapi.json`

| Method | Path | Success | Notes |
|---|---|---|---|
| GET | `/api/orders` | 200 `{ orders }` | oldest first |
| POST | `/api/orders` | 201 `Order` | amount derived from `lines`; `orderId` optional |
| GET | `/api/orders/{orderId}` | 200 `Order` | 404 when missing |
| POST | `/api/orders/{orderId}/pay` | 200 `PayOrderResponse` | idempotent per order; optional `amountCents` must equal order total |

`PayOrderResponse` currently carries `paymentId`, `orderId`, `status: "PAID"`,
`amountCents`, `remainingStock` (first line's SKU), `stockBySku` (all order
SKUs) and `replayed`. Additional success fields must be optional increments
(BR-8).

### Inventory — `contracts/inventory.openapi.json`

| Method | Path | Success | Notes |
|---|---|---|---|
| GET | `/api/inventory` | 200 `{ items }` | sorted by SKU |
| GET | `/api/inventory/{sku}` | 200 item + `reservations` | 404 for unknown SKU |
| POST | `/api/inventory/reservations` | 201 new / 200 replay `{ reservation, remainingStock, replayed }` | idempotent per `(orderId, sku)` |
| POST | `/api/inventory/restocks` | 201 new / 200 replay `{ restock, remainingStock, replayed }` | idempotent per `(refundId, sku)` |

### Billing — `contracts/billing.openapi.json`

| Method | Path | Success | Notes |
|---|---|---|---|
| GET | `/api/invoices` | 200 `{ invoices }` | oldest first |
| POST | `/api/invoices` | 201 new / 200 replay `{ invoice, replayed }` | one invoice per order; body `{ orderId }` |
| GET | `/api/invoices/{invoiceId}` | 200 `Invoice` | 404 when missing |

`Invoice` and `InvoiceLine` fee fields (`amountCents`, `feeRateBps`,
`feeCents`, `subtotalCents`, `feeCents`, `totalCents`) are required and round
half-up per line (BR-1).

### Refunds — `contracts/refund.openapi.json`

| Method | Path | Success | Notes |
|---|---|---|---|
| GET | `/api/refunds` | 200 `{ refunds }` | oldest first |
| POST | `/api/refunds` | 201 `Refund` | body `{ orderId, amountCents, reason? }`; only for paid orders |
| GET | `/api/refunds/{refundId}` | 200 `Refund` | 404 when missing |
| POST | `/api/refunds/{refundId}/complete` | 200 `RefundCompletionResult` | atomic; replay-safe; delivery attempted after commit |

`RefundCompletionResult` carries `{ refund, replayed, restockedQuantity,
delivered, outbox, notification? }`. `outbox` is the current
`refund.completed:<refundId>` row (or `null` when none exists).

### Notifications — `contracts/notifications.openapi.json`

| Method | Path | Success | Notes |
|---|---|---|---|
| GET | `/api/notifications` | 200 `{ notifications }` | delivered records, one per event key |
| GET | `/api/notifications/outbox` | 200 `{ messages }` | optional `?status=PENDING|DELIVERED` |
| POST | `/api/notifications/dispatch` | 200 `{ attempted, delivered, failed, results }` | retries every pending row once; failures are report fields, not HTTP errors |

## Idempotency and concurrency

- **Payments**: at most one successful capture and one payment record per
  order. Completed payments replay before any side effect; concurrent pay
  requests for one order share the single in-flight attempt.
- **Reservations**: keyed by `(orderId, sku)`; the request's
  `idempotencyKey` is recorded but not the dedupe identity. Reserving and
  restocking are synchronous, so a check and its stock update cannot
  interleave.
- **Refund completion**: one unit of work serialises transactions and wraps
  them in a snapshot of the in-memory database; a thrown error restores every
  table. Delivery is attempted only after commit and is deduplicated per outbox
  row; repeated or concurrent completion of the same refund is a replay.
- **Outbox**: enqueue deduplicates on `eventKey`; delivery is at least once,
  notification records are unique per `eventKey`, and failures stay `PENDING`
  with `attempts`/`lastError` for the next `dispatch` call.

## Contracts and validation

- Five files under `contracts/`, OpenAPI 3.0.3, with full `/api/...` paths and
  inline `servers` pointing at the local dev server.
- Every operation documents at least one `2xx` and one `4xx` response, each
  with a JSON schema; errors use the shared envelope.
- Only backward-compatible additive changes are allowed (BR-8).
  `pnpm validate:openapi` runs a dependency-free structural check;
  `test/api/contracts.openapi.test.ts` checks the same guarantees plus key
  required fields.
