import type { PayOrderResponse } from "../../../../shared/domain-types.js";
import { formatUsd } from "../../../../shared/money.js";

export interface PaymentReceiptProps {
  /** The pay-order result returned by the API. */
  payment?: PayOrderResponse | null;
  orderId?: string;
  paymentId?: string;
  amountCents?: number;
  remainingStock?: number;
  replayed?: boolean;
  status?: string;
}

/**
 * Confirmation shown after a successful payment. It accepts either the whole
 * payment result or its individual fields.
 */
export function PaymentReceipt(props: PaymentReceiptProps) {
  const payment = props.payment ?? null;
  const orderId = props.orderId ?? payment?.orderId;
  const paymentId = props.paymentId ?? payment?.paymentId;
  const amountCents = props.amountCents ?? payment?.amountCents;
  const remainingStock = props.remainingStock ?? payment?.remainingStock;
  const replayed = props.replayed ?? payment?.replayed;
  const status = props.status ?? payment?.status ?? "PAID";
  return (
    <section
      data-testid="payment-receipt"
      className="rounded-xl border border-emerald-200 bg-emerald-50 p-5 shadow-sm"
    >
      <div className="flex items-start justify-between gap-4">
        <div>
          <h2 className="text-sm font-semibold uppercase tracking-wide text-emerald-700">
            Payment receipt
          </h2>
          <p className="mt-1 text-sm text-emerald-900">
            Payment confirmed{replayed ? " (idempotent replay)" : ""}.
          </p>
        </div>
        <span className="rounded-full bg-emerald-600 px-3 py-1 text-xs font-semibold text-white">
          {status}
        </span>
      </div>
      <dl className="mt-4 grid grid-cols-2 gap-x-6 gap-y-2 text-sm">
        {orderId ? (
          <>
            <dt className="text-emerald-700">Order</dt>
            <dd className="font-mono text-emerald-950">{orderId}</dd>
          </>
        ) : null}
        {paymentId ? (
          <>
            <dt className="text-emerald-700">Payment</dt>
            <dd className="font-mono text-emerald-950">{paymentId}</dd>
          </>
        ) : null}
        {amountCents !== undefined ? (
          <>
            <dt className="text-emerald-700">Amount</dt>
            <dd className="tabular-nums text-emerald-950">{formatUsd(amountCents)}</dd>
          </>
        ) : null}
        {remainingStock !== undefined ? (
          <>
            <dt className="text-emerald-700">Remaining stock</dt>
            <dd className="tabular-nums text-emerald-950">{remainingStock}</dd>
          </>
        ) : null}
      </dl>
    </section>
  );
}
