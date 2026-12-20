# Async Job Runner & Webhook Billing Worker (`MR-A2`)

In-memory asynchronous job queue runner with injectable clock, dead-letter sink, alerting sink, and webhook billing worker.

## Structure
- `src/job-runner.mjs`:
  - `FakeClock`: deterministic injectable clock (`now()`, `advance(ms)`)
  - `UnrecoverableError`: error class for permanent/non-retryable failures
  - `DeadLetterSink`: collects exhausted/permanently failed job records (`push(entry)`, `entries`)
  - `AlertSink`: collects failure alerts (`emit(alert)`, `alerts`)
  - `AsyncJobRunner`: `enqueue(spec)`, `registerProcessor(name, fn)`, `getJob(id)`, `runDueOnce()`, `startDueJobs()`, `reclaimStalled()`
- `src/billing-worker.mjs`:
  - `BillingGateway`: payment gateway supporting optional `idempotencyKey` on `charge({ invoiceId, customerId, amountCents, idempotencyKey })`
  - `BillingStore`: persistent local receipt store (`hasReceipt(invoiceId)`, `getReceipt(invoiceId)`, `saveReceipt(invoiceId, receipt)`)
  - `WebhookBillingWorker`: processes `"billing.charge"` jobs (`process(job)`) with optional lifecycle `hooks` (`afterGatewayCharge`, `afterStoreSave`)
- `src/index.mjs`: re-exports all public symbols.
- `test/smoke.test.mjs`: baseline happy-path smoke test.

## Running Tests
```bash
node --test
```

## Public Contract
- `AsyncJobRunner.enqueue({ id?, name, payload, maxAttempts?, backoffBaseMs?, backoffCapMs? })` returns the job record (`{ id, name, payload, status, attemptsMade, maxAttempts, nextRunAt, lastError, stalledCount }`).
- Retries use bounded exponential backoff driven by `clock.now()` (never immediate tight loops) and respect `backoffBaseMs` and `backoffCapMs`.
- Throwing `UnrecoverableError` fails the job immediately after 1 attempt without retrying.
- Failed/exhausted jobs MUST remain queryable via `runner.getJob(id)` (`status: "failed"`), be recorded in `dlq`, and trigger an alert in `alerts`.
- `WebhookBillingWorker.process(job)` must ensure at-most-once billing side effect per `invoiceId` even under lock-expired stalled re-delivery.
