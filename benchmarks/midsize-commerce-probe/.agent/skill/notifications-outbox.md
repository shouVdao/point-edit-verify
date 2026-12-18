# Notifications & Outbox

**Covers:** `src/features/notifications/**`, `server/domains/notifications/**`,
`server/infra/outbox-store.ts`, `contracts/notifications.openapi.json`.

**Public rules:** BR-6, BR-8 in `docs/business-rules.md`.

## Invariant

- **`notifications.outbox-dedupe` (critical)** — one outbox row per event key,
  at-least-once delivery, retry after failure without duplicating the
  notification record. Verify:
  `test/invariants/notifications.outbox-dedupe.test.ts`.

## Delivery model

- `NotificationsService.enqueue(input)` writes a `PENDING` outbox row with
  `eventKey`, `topic`, `title`, `body`, `payload`, `attempts: 0` and
  `createdAt` from the injected clock. A repeated `eventKey` returns the
  existing row. Enqueue never calls the dispatcher; it is safe to call inside
  a business transaction.
- `dispatchMessage(id)` / `dispatchPending()` deliver rows through the
  `OutboxDispatcher` port. On success the row becomes `DELIVERED` with
  `attempts + 1` and `deliveredAt`, and one notification record is upserted
  for the event key. On failure the row stays `PENDING` with `attempts + 1`
  and `lastError`, no notification is created, and the failure is returned in
  the dispatch result (not thrown as an HTTP error).
- Concurrent deliveries of one message share a single in-flight attempt, so a
  retry racing another retry cannot deliver or record twice.
- `POST /api/notifications/dispatch` retries every pending row once and
  reports `{ attempted, delivered, failed, results }`.

## Gotchas

- Delivering while holding the business transaction open couples notification
  availability to refund correctness; enqueue in the transaction, deliver
  after commit.
- Deduplicating only in the notification read model lets duplicate outbox rows
  accumulate; deduplicate on `eventKey` at enqueue as well.
- Treating a failed delivery as fatal rolls back a refund that should already
  be durable; the row must remain `PENDING` for retry.
- Returning or recording the same event twice after a retry breaks the
  one-record-per-event-key guarantee; upsert by `eventKey`.

## Manual verification

`pnpm test -- test/invariants/notifications.outbox-dedupe.test.ts test/unit/notifications.test.ts test/api/refund.api.test.ts`
