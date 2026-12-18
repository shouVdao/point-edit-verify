# Billing & Invoices

**Covers:** `src/features/billing/**`, `server/domains/billing/**`,
`contracts/billing.openapi.json`, `shared/domain-types.ts`.

**Public rules:** BR-1, BR-4, BR-8 in `docs/business-rules.md`.

## Invariant

- **`billing.fee-rounding` (critical)** — round each invoice line's fee
  half-up on that line's extended amount, then sum the rounded line fees.
  Verify: `test/invariants/billing.fee-rounding.test.ts`.

## Pricing model

- `billing/pricing.ts` is the single source of arithmetic:
  `roundHalfUp(amountCents, rateBps)` and
  `priceInvoiceLines(inputs, feeRateBps)`; the default rate is 750 bps.
- Formula: `line.feeCents = floor((line.amountCents * feeRateBps + 5000) /
  10000)`. Integer math only. `amountCents = unitPriceCents * quantity`.
- `Invoice.subtotalCents = Σ line.amountCents`, `Invoice.feeCents = Σ
  line.feeCents`, `Invoice.totalCents = subtotalCents + feeCents`.
- A 100-cent line at 750 bps is 7.5 → 8; a 99-cent line is 7.425 → 7.
  Two 101-cent lines are 8 + 8 = 16, whereas rounding the 202-cent subtotal
  would give 15.
- `BillingService.issueInvoice(orderId)` issues at most one invoice per order:
  the first call creates it, later calls replay the same `invoiceId` with
  `replayed: true`.

## Contract

`billing.openapi.json` marks `Invoice` and `InvoiceLine` fee fields as
`required` on both the invoice and each line, and documents `201`, `200`
replay, `400` and `404` on invoice issuance. Existing required fields and
types must not be removed or tightened (BR-8).

## Gotchas

- Summing line amounts first and rounding once changes the fee total; it is a
  regression even when the totals look plausible.
- `Math.round` on floats is not a safe substitute for the integer formula;
  binary floating point can round some exact half-cent cases the wrong way.
- An invoice is not a per-request document: a second request for the same
  order must return the original invoice, not create another id.
- Do not round the fee again when serialising the HTTP response; the stored
  integer cents are already final.

## Manual verification

`pnpm test -- test/invariants/billing.fee-rounding.test.ts test/unit/billing.test.ts test/api/contracts.openapi.test.ts`
