import type { Order } from "../../../../shared/domain-types.js";
import { formatUsd } from "../../../../shared/money.js";

export interface OrderSummaryProps {
  order: Order;
}

export function OrderSummary({ order }: OrderSummaryProps) {
  return (
    <section
      data-testid="order-summary"
      className="rounded-xl border border-slate-200 bg-white p-5 shadow-sm"
    >
      <div className="flex items-start justify-between gap-4">
        <div>
          <h2 className="text-sm font-semibold uppercase tracking-wide text-slate-500">
            Order summary
          </h2>
          <p className="mt-1 font-mono text-sm text-slate-700">{order.orderId}</p>
          <p className="text-sm text-slate-500">{order.customerName}</p>
        </div>
        <span className="rounded-full bg-slate-100 px-3 py-1 text-xs font-semibold text-slate-700">
          {order.status}
        </span>
      </div>
      <ul className="mt-4 divide-y divide-slate-100">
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
      <div className="mt-4 flex items-center justify-between border-t border-slate-200 pt-3 text-sm">
        <span className="font-medium text-slate-600">Total</span>
        <span className="text-lg font-semibold tabular-nums text-slate-900">
          {formatUsd(order.amountCents)}
        </span>
      </div>
    </section>
  );
}
