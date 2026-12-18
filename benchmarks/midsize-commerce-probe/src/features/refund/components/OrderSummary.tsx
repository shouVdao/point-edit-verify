import type { Order, RefundRecord } from "../../../../shared/domain-types.js";
import { formatUsd } from "../../../../shared/money.js";

export interface RefundOrderSummaryProps {
  refund: RefundRecord;
  order?: Order | null;
}

/** Refund page summary: the refund request and the order it returns stock for. */
export function OrderSummary({ refund, order }: RefundOrderSummaryProps) {
  const statusStyle =
    refund.status === "COMPLETED"
      ? "bg-emerald-100 text-emerald-700"
      : refund.status === "CANCELLED"
        ? "bg-slate-200 text-slate-600"
        : "bg-amber-100 text-amber-800";
  return (
    <section
      data-testid="refund-order-summary"
      className="rounded-xl border border-slate-200 bg-white p-5 shadow-sm"
    >
      <div className="flex items-start justify-between gap-4">
        <div>
          <h2 className="text-sm font-semibold uppercase tracking-wide text-slate-500">
            Refund summary
          </h2>
          <p className="mt-1 font-mono text-sm text-slate-700">{refund.refundId}</p>
          <p className="text-sm text-slate-500">
            Order <span className="font-mono text-xs text-slate-700">{refund.orderId}</span> ·
            payment <span className="font-mono text-xs text-slate-700">{refund.paymentId}</span>
          </p>
        </div>
        <span className={`rounded-full px-3 py-1 text-xs font-semibold ${statusStyle}`}>
          {refund.status}
        </span>
      </div>

      <p className="mt-4 text-sm text-slate-600">
        <span className="font-medium text-slate-800">Reason:</span> {refund.reason}
      </p>

      {order ? (
        <div className="mt-4 rounded-lg border border-slate-100 bg-slate-50 p-4">
          <div className="flex items-center justify-between gap-4 text-sm">
            <span className="font-medium text-slate-800">{order.customerName}</span>
            <span className="text-xs text-slate-500">
              Ordered {order.createdAt}
            </span>
          </div>
          <ul className="mt-2 divide-y divide-slate-200">
            {order.lines.map((line) => (
              <li key={line.sku} className="flex items-center justify-between gap-4 py-2 text-sm">
                <span>
                  <span className="font-medium text-slate-800">{line.sku}</span>
                  <span className="text-slate-500"> × {line.quantity}</span>
                </span>
                <span className="tabular-nums text-slate-700">
                  {formatUsd(line.unitPriceCents * line.quantity)}
                </span>
              </li>
            ))}
          </ul>
          <div className="mt-2 flex items-center justify-between border-t border-slate-200 pt-2 text-sm">
            <span className="text-slate-500">Order total</span>
            <span className="font-semibold tabular-nums text-slate-900">
              {formatUsd(order.amountCents)}
            </span>
          </div>
        </div>
      ) : null}

      <div className="mt-4 flex items-center justify-between border-t border-slate-200 pt-3 text-sm">
        <span className="font-medium text-slate-600">Refund amount</span>
        <span className="text-lg font-semibold tabular-nums text-slate-900">
          {formatUsd(refund.amountCents)}
        </span>
      </div>
    </section>
  );
}
