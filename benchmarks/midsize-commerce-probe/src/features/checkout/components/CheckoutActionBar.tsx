export interface CheckoutActionBarProps {
  /** True while a payment request is in flight. */
  isSubmitting?: boolean;
  /** Alias used by some callers for the same pending state. */
  pending?: boolean;
  disabled?: boolean;
  onPlaceOrder?: () => void;
  onCancel?: () => void;
  totalLabel?: string;
}

/**
 * Sticky bottom action bar for the checkout page. The primary "Place order"
 * button is disabled while `isSubmitting` or `pending` is true so a click
 * cannot start a second payment request.
 */
export function CheckoutActionBar({
  isSubmitting = false,
  pending = false,
  disabled = false,
  onPlaceOrder,
  onCancel,
  totalLabel,
}: CheckoutActionBarProps) {
  const busy = isSubmitting || pending;
  const blocked = busy || disabled;
  return (
    <div
      data-testid="checkout-action-bar"
      className="mt-6 flex flex-col-reverse items-stretch justify-between gap-3 rounded-xl border border-slate-200 bg-white p-4 shadow-sm sm:flex-row sm:items-center"
    >
      <div className="flex items-center gap-3">
        <button
          type="button"
          data-testid="checkout-cancel-button"
          onClick={onCancel}
          className="rounded-md border border-slate-300 bg-white px-4 py-2 text-sm font-medium text-slate-700 transition hover:bg-slate-50"
        >
          Cancel
        </button>
        {totalLabel ? (
          <span className="text-sm text-slate-500">
            Total due{" "}
            <span className="font-semibold tabular-nums text-slate-900">{totalLabel}</span>
          </span>
        ) : null}
      </div>
      <div className="flex items-center gap-3">
        {busy ? (
          <span role="status" className="text-sm text-slate-500">
            Processing payment…
          </span>
        ) : null}
        <button
          type="button"
          data-testid="place-order-button"
          onClick={onPlaceOrder}
          disabled={blocked}
          aria-busy={busy}
          className="inline-flex items-center justify-center rounded-md bg-indigo-600 px-4 py-2 text-sm font-semibold text-white shadow-sm transition hover:bg-indigo-500 disabled:cursor-not-allowed disabled:opacity-60"
        >
          Place order
        </button>
      </div>
    </div>
  );
}
