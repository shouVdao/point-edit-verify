import type { RefundRecord } from "../../../../shared/domain-types.js";

export interface RefundActionBarProps {
  refund?: RefundRecord | null;
  isSubmitting?: boolean;
  disabled?: boolean;
  onComplete?: () => void;
  onCancel?: () => void;
}

export function RefundActionBar({
  refund,
  isSubmitting = false,
  disabled = false,
  onComplete,
  onCancel,
}: RefundActionBarProps) {
  const completable = refund?.status === "PENDING";
  const blocked = isSubmitting || disabled || !completable;
  return (
    <div
      data-testid="refund-action-bar"
      className="mt-6 flex flex-col-reverse items-stretch justify-between gap-3 rounded-xl border border-slate-200 bg-white p-4 shadow-sm sm:flex-row sm:items-center"
    >
      <button
        type="button"
        onClick={onCancel}
        className="rounded-md border border-slate-300 bg-white px-4 py-2 text-sm font-medium text-slate-700 transition hover:bg-slate-50"
      >
        Back to refunds
      </button>
      <div className="flex items-center gap-3">
        {isSubmitting ? (
          <span role="status" className="text-sm text-slate-500">
            Completing refund…
          </span>
        ) : null}
        <button
          type="button"
          data-testid="complete-refund-button"
          onClick={onComplete}
          disabled={blocked}
          aria-busy={isSubmitting}
          className="inline-flex items-center justify-center rounded-md bg-emerald-600 px-4 py-2 text-sm font-semibold text-white shadow-sm transition hover:bg-emerald-500 disabled:cursor-not-allowed disabled:opacity-60"
        >
          Complete refund
        </button>
      </div>
    </div>
  );
}
