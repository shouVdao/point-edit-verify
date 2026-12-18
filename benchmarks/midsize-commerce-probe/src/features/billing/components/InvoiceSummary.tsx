import type { Invoice } from "../../../../shared/domain-types.js";
import { formatUsd } from "../../../../shared/money.js";

export interface InvoiceSummaryProps {
  invoice: Invoice;
}

export function InvoiceSummary({ invoice }: InvoiceSummaryProps) {
  return (
    <section
      data-testid="invoice-summary"
      className="rounded-xl border border-slate-200 bg-white p-5 shadow-sm"
    >
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h2 className="text-sm font-semibold uppercase tracking-wide text-slate-500">
            Invoice
          </h2>
          <p className="mt-1 font-mono text-sm text-slate-700">{invoice.invoiceId}</p>
          <p className="text-sm text-slate-500">
            {invoice.customerName} · order{" "}
            <span className="font-mono text-xs text-slate-700">{invoice.orderId}</span>
          </p>
        </div>
        <div className="text-right">
          <span className="rounded-full bg-indigo-100 px-3 py-1 text-xs font-semibold text-indigo-700">
            {invoice.status}
          </span>
          <p className="mt-2 text-xs text-slate-500">
            Issued {invoice.issuedAt}
          </p>
        </div>
      </div>

      <div className="mt-5 overflow-x-auto">
        <table className="min-w-full divide-y divide-slate-200 text-sm">
          <thead className="text-left text-xs uppercase tracking-wide text-slate-500">
            <tr>
              <th scope="col" className="py-2 pr-4 font-semibold">Line</th>
              <th scope="col" className="py-2 pr-4 text-right font-semibold">Qty</th>
              <th scope="col" className="py-2 pr-4 text-right font-semibold">Amount</th>
              <th scope="col" className="py-2 pr-4 text-right font-semibold">Fee rate</th>
              <th scope="col" className="py-2 text-right font-semibold">Fee</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            {invoice.lines.map((line) => (
              <tr key={line.sku}>
                <td className="py-2 pr-4">
                  <span className="font-medium text-slate-900">{line.description}</span>
                  <span className="ml-2 font-mono text-xs text-slate-500">{line.sku}</span>
                </td>
                <td className="py-2 pr-4 text-right tabular-nums text-slate-700">
                  {line.quantity}
                </td>
                <td className="py-2 pr-4 text-right tabular-nums text-slate-700">
                  {formatUsd(line.amountCents)}
                </td>
                <td className="py-2 pr-4 text-right tabular-nums text-slate-500">
                  {(line.feeRateBps / 100).toFixed(2)}%
                </td>
                <td className="py-2 text-right tabular-nums text-slate-900">
                  {formatUsd(line.feeCents)}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <dl className="ml-auto mt-4 max-w-xs space-y-1.5 text-sm">
        <div className="flex justify-between gap-8">
          <dt className="text-slate-500">Subtotal</dt>
          <dd className="tabular-nums text-slate-900">{formatUsd(invoice.subtotalCents)}</dd>
        </div>
        <div className="flex justify-between gap-8">
          <dt className="text-slate-500">Platform fees</dt>
          <dd className="tabular-nums text-slate-900">{formatUsd(invoice.feeCents)}</dd>
        </div>
        <div className="flex justify-between gap-8 border-t border-slate-200 pt-1.5 font-semibold">
          <dt className="text-slate-700">Total</dt>
          <dd className="tabular-nums text-slate-900">{formatUsd(invoice.totalCents)}</dd>
        </div>
      </dl>
    </section>
  );
}
