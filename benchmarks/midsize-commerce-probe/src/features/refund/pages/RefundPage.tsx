import { useEffect, useMemo, useState } from "react";
import type { Order, RefundRecord } from "../../../../shared/domain-types.js";
import { formatUsd } from "../../../../shared/money.js";
import { completeRefund, fetchRefundOrder, fetchRefunds } from "../api.js";
import { OrderSummary } from "../components/OrderSummary.js";
import { RefundActionBar } from "../components/RefundActionBar.js";

export interface RefundPageProps {
  /** Optional preloaded refunds for static rendering and UI tests. */
  initialRefunds?: readonly RefundRecord[];
  initialRefundId?: string;
  initialOrder?: Order | null;
}

export function RefundPage({
  initialRefunds,
  initialRefundId,
  initialOrder,
}: RefundPageProps = {}) {
  const [refunds, setRefunds] = useState<RefundRecord[]>(() => [...(initialRefunds ?? [])]);
  const [selectedRefundId, setSelectedRefundId] = useState<string | undefined>(
    () =>
      initialRefundId ??
      initialRefunds?.find((refund) => refund.status === "PENDING")?.refundId ??
      initialRefunds?.[0]?.refundId
  );
  const [order, setOrder] = useState<Order | null>(initialOrder ?? null);
  const [loading, setLoading] = useState(initialRefunds === undefined);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);

  useEffect(() => {
    if (initialRefunds !== undefined) {
      return;
    }
    let cancelled = false;
    fetchRefunds()
      .then((list) => {
        if (cancelled) {
          return;
        }
        setRefunds(list);
        setSelectedRefundId(
          (previous) =>
            previous ??
            list.find((refund) => refund.status === "PENDING")?.refundId ??
            list[0]?.refundId
        );
      })
      .catch((cause: unknown) => {
        if (!cancelled) {
          setError(cause instanceof Error ? cause.message : String(cause));
        }
      })
      .finally(() => {
        if (!cancelled) {
          setLoading(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [initialRefunds]);

  const selectedRefund = useMemo(
    () => refunds.find((refund) => refund.refundId === selectedRefundId) ?? refunds[0],
    [refunds, selectedRefundId]
  );
  const selectedOrderId = selectedRefund?.orderId;

  useEffect(() => {
    if (initialOrder !== undefined) {
      return;
    }
    if (selectedOrderId === undefined) {
      setOrder(null);
      return;
    }
    let cancelled = false;
    fetchRefundOrder(selectedOrderId)
      .then((loaded) => {
        if (!cancelled) {
          setOrder(loaded);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setOrder(null);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [initialOrder, selectedOrderId]);

  const handleComplete = async () => {
    if (!selectedRefund || isSubmitting || selectedRefund.status !== "PENDING") {
      return;
    }
    setIsSubmitting(true);
    setError(null);
    setMessage(null);
    try {
      const result = await completeRefund(selectedRefund.refundId);
      setRefunds((previous) =>
        previous.map((refund) =>
          refund.refundId === result.refund.refundId ? result.refund : refund
        )
      );
      setMessage(
        result.replayed
          ? `Refund ${result.refund.refundId} was already completed; no additional stock was returned.`
          : `Refund ${result.refund.refundId} completed. Restocked ${result.restockedQuantity} unit(s). ${
              result.delivered ? "Notification delivered." : "Notification is queued for retry."
            }`
      );
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <div data-testid="refund-page" className="space-y-6">
      <header>
        <p className="text-xs font-semibold uppercase tracking-[0.2em] text-indigo-600">
          Refunds
        </p>
        <h1 className="mt-1 text-2xl font-semibold tracking-tight text-slate-900">
          Refund queue
        </h1>
        <p className="mt-1 max-w-2xl text-sm text-slate-500">
          Completing a pending refund returns its order lines to stock, marks the refund
          completed, and queues one notification — atomically. Notification delivery
          failures are retried without repeating the restock.
        </p>
      </header>

      {error ? (
        <p role="alert" className="rounded-lg border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-700">
          {error}
        </p>
      ) : null}
      {message ? (
        <p role="status" className="rounded-lg border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-800">
          {message}
        </p>
      ) : null}
      {loading ? <p className="text-sm text-slate-500">Loading refunds…</p> : null}

      {!loading && refunds.length === 0 ? (
        <p className="rounded-xl border border-dashed border-slate-300 p-6 text-sm text-slate-500">
          There are no refunds to review.
        </p>
      ) : null}

      {refunds.length > 0 ? (
        <div className="flex flex-wrap items-center gap-2" aria-label="Choose a refund">
          <span className="text-xs font-semibold uppercase tracking-wide text-slate-500">
            Refunds
          </span>
          {refunds.map((refund) => (
            <button
              key={refund.refundId}
              type="button"
              onClick={() => {
                setSelectedRefundId(refund.refundId);
                setMessage(null);
                setError(null);
              }}
              className={
                refund.refundId === selectedRefund?.refundId
                  ? "rounded-md bg-slate-900 px-3 py-1.5 font-mono text-xs text-white"
                  : "rounded-md border border-slate-200 bg-white px-3 py-1.5 font-mono text-xs text-slate-600 hover:bg-slate-50"
              }
            >
              {refund.refundId} · {formatUsd(refund.amountCents)} · {refund.status}
            </button>
          ))}
        </div>
      ) : null}

      {selectedRefund ? (
        <>
          <OrderSummary refund={selectedRefund} order={order} />
          <RefundActionBar
            refund={selectedRefund}
            isSubmitting={isSubmitting}
            onComplete={() => {
              void handleComplete();
            }}
            onCancel={() => {
              if (typeof window !== "undefined") {
                window.location.assign("/refunds");
              }
            }}
          />
        </>
      ) : null}
    </div>
  );
}
