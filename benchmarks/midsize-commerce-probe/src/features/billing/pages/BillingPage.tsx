import { useState } from "react";
import { useBilling } from "../hooks/useBilling.js";
import { InvoiceSummary } from "../components/InvoiceSummary.js";

export function BillingPage() {
  const { invoices, loading, issuing, error, reload, issue } = useBilling();
  const [orderId, setOrderId] = useState("ord-1001");
  const [notice, setNotice] = useState<string | null>(null);

  const handleIssue = async () => {
    setNotice(null);
    const result = await issue(orderId);
    if (result) {
      setNotice(
        result.replayed
          ? `Order ${orderId} already has invoice ${result.invoice.invoiceId}; returned the existing invoice.`
          : `Issued invoice ${result.invoice.invoiceId} for order ${orderId}.`
      );
    }
  };

  return (
    <div data-testid="billing-page" className="space-y-6">
      <header className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <p className="text-xs font-semibold uppercase tracking-[0.2em] text-indigo-600">
            Billing
          </p>
          <h1 className="mt-1 text-2xl font-semibold tracking-tight text-slate-900">
            Invoices
          </h1>
          <p className="mt-1 max-w-2xl text-sm text-slate-500">
            Every order gets at most one invoice. Platform fees are rounded half-up on
            each line before the line fees are summed.
          </p>
        </div>
        <button
          type="button"
          onClick={reload}
          className="rounded-md border border-slate-300 bg-white px-4 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50"
        >
          Refresh
        </button>
      </header>

      <div className="flex flex-wrap items-end gap-3 rounded-xl border border-slate-200 bg-white p-4 shadow-sm">
        <label className="flex flex-col gap-1 text-xs font-semibold uppercase tracking-wide text-slate-500">
          Order id
          <input
            value={orderId}
            onChange={(event) => setOrderId(event.target.value)}
            placeholder="ord-1001"
            className="w-48 rounded-md border border-slate-300 px-3 py-2 font-mono text-sm font-normal normal-case tracking-normal text-slate-900 outline-none focus:border-indigo-500"
          />
        </label>
        <button
          type="button"
          onClick={() => {
            void handleIssue();
          }}
          disabled={issuing || orderId.trim().length === 0}
          className="rounded-md bg-indigo-600 px-4 py-2 text-sm font-semibold text-white hover:bg-indigo-500 disabled:cursor-not-allowed disabled:opacity-60"
        >
          {issuing ? "Issuing…" : "Issue invoice"}
        </button>
        {notice ? (
          <p role="status" className="text-sm text-slate-600">
            {notice}
          </p>
        ) : null}
      </div>

      {error ? (
        <p role="alert" className="rounded-lg border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-700">
          {error}
        </p>
      ) : null}
      {loading ? <p className="text-sm text-slate-500">Loading invoices…</p> : null}
      {!loading && invoices.length === 0 ? (
        <p className="rounded-xl border border-dashed border-slate-300 p-6 text-sm text-slate-500">
          No invoices have been issued yet.
        </p>
      ) : null}
      <div className="space-y-4">
        {invoices.map((invoice) => (
          <InvoiceSummary key={invoice.invoiceId} invoice={invoice} />
        ))}
      </div>
    </div>
  );
}
