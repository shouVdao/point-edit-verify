import { useState } from "react";
import type { PayOrderResponse } from "../server/models.js";
import { PayButton } from "./features/checkout/PayButton.js";

export function App() {
  const [lastPayment, setLastPayment] = useState<PayOrderResponse | null>(null);

  return (
    <div className="min-h-screen bg-slate-950 text-slate-100">
      <main className="mx-auto max-w-2xl px-6 py-12">
        <header className="mb-8 border-b border-slate-800 pb-6">
          <p className="text-xs font-semibold uppercase tracking-widest text-indigo-400">
            Point. Edit. Verify. Full-Stack Probe
          </p>
          <h1 className="mt-1 text-2xl font-bold tracking-tight">
            Checkout Payment Vertical Slice
          </h1>
          <p className="mt-1 text-sm text-slate-400">
            Point at PayButton to verify T1 zero-token fast-path edits in a real Vite browser session.
          </p>
        </header>

        <section className="rounded-xl border border-slate-800 bg-slate-900/70 p-6">
          <div className="mb-4 flex items-center justify-between text-sm">
            <span className="text-slate-300">Order #ord-1001 (2x SKU-WIDGET)</span>
            <span className="font-mono font-semibold text-indigo-300">$199.00</span>
          </div>

          <PayButton
            orderId="ord-1001"
            amount={199}
            idempotencyKey="ui-idem-ord-1001"
            onPaid={(result) => setLastPayment(result)}
          />

          {lastPayment && (
            <p
              id="checkout-payment-status"
              className="mt-4 rounded-lg bg-emerald-950/60 px-3 py-2 text-xs text-emerald-300"
            >
              Paid ({lastPayment.paymentId}) · remainingStock: {lastPayment.remainingStock} · replayed: {String(lastPayment.replayed)}
            </p>
          )}
        </section>
      </main>
    </div>
  );
}
