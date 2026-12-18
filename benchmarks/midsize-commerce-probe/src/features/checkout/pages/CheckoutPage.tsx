import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Order, PayOrderResponse } from "../../../../shared/domain-types.js";
import { formatUsd } from "../../../../shared/money.js";
import { ApiClientError } from "../../../shared/api-client.js";
import { fetchOrders, payOrder } from "../api.js";
import { CheckoutActionBar } from "../components/CheckoutActionBar.js";
import { OrderSummary } from "../components/OrderSummary.js";
import { PaymentReceipt } from "../components/PaymentReceipt.js";

export interface CheckoutPageProps {
  /** Optional preloaded orders for static rendering and UI tests. */
  initialOrders?: readonly Order[];
  initialPayment?: PayOrderResponse | null;
  initialOrderId?: string;
}

export function CheckoutPage({
  initialOrders,
  initialPayment = null,
  initialOrderId,
}: CheckoutPageProps = {}) {
  const [orders, setOrders] = useState<Order[]>(() => [...(initialOrders ?? [])]);
  const [selectedOrderId, setSelectedOrderId] = useState<string | undefined>(initialOrderId);
  const [payment, setPayment] = useState<PayOrderResponse | null>(initialPayment);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(initialOrders === undefined);
  const attemptRef = useRef(0);

  useEffect(() => {
    if (initialOrders !== undefined) {
      return;
    }
    let cancelled = false;
    fetchOrders()
      .then((list) => {
        if (cancelled) {
          return;
        }
        setOrders(list);
        setSelectedOrderId(
          (previous) => previous ?? list.find((order) => order.status === "PENDING")?.orderId ?? list[0]?.orderId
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
  }, [initialOrders]);

  const order = useMemo(
    () => orders.find((candidate) => candidate.orderId === selectedOrderId) ?? orders[0],
    [orders, selectedOrderId]
  );

  const handlePlaceOrder = useCallback(async () => {
    if (!order || isSubmitting) {
      return;
    }
    setIsSubmitting(true);
    setError(null);
    attemptRef.current += 1;
    try {
      const result = await payOrder(order.orderId, {
        idempotencyKey: `checkout-${order.orderId}-${attemptRef.current}`,
      });
      setPayment(result);
      setOrders((previous) =>
        previous.map((candidate) =>
          candidate.orderId === result.orderId ? { ...candidate, status: "PAID" } : candidate
        )
      );
    } catch (cause) {
      setError(
        cause instanceof ApiClientError
          ? `${cause.message} (${cause.code})`
          : cause instanceof Error
            ? cause.message
            : String(cause)
      );
    } finally {
      setIsSubmitting(false);
    }
  }, [isSubmitting, order]);

  return (
    <div data-testid="checkout-page" className="space-y-6">
      <header>
        <p className="text-xs font-semibold uppercase tracking-[0.2em] text-indigo-600">
          Checkout
        </p>
        <h1 className="mt-1 text-2xl font-semibold tracking-tight text-slate-900">
          Review and pay
        </h1>
        <p className="mt-1 max-w-2xl text-sm text-slate-500">
          Confirm the order, then place it. Payment retries are safe: inventory is
          reserved once per order line and a successful payment is replayed.
        </p>
      </header>

      {error ? (
        <p
          role="alert"
          className="rounded-lg border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-700"
        >
          {error}
        </p>
      ) : null}

      {loading ? (
        <p className="text-sm text-slate-500">Loading orders…</p>
      ) : null}

      {order ? <OrderSummary order={order} /> : null}
      {!order && !loading ? (
        <p className="rounded-xl border border-dashed border-slate-300 p-6 text-sm text-slate-500">
          No orders are waiting for checkout.
        </p>
      ) : null}

      {orders.length > 1 ? (
        <div className="flex flex-wrap items-center gap-2" aria-label="Choose an order">
          <span className="text-xs font-semibold uppercase tracking-wide text-slate-500">
            Orders
          </span>
          {orders.map((candidate) => (
            <button
              key={candidate.orderId}
              type="button"
              onClick={() => {
                setSelectedOrderId(candidate.orderId);
                setPayment(null);
              }}
              className={
                candidate.orderId === order?.orderId
                  ? "rounded-md bg-slate-900 px-3 py-1.5 font-mono text-xs text-white"
                  : "rounded-md border border-slate-200 bg-white px-3 py-1.5 font-mono text-xs text-slate-600 hover:bg-slate-50"
              }
            >
              {candidate.orderId}
            </button>
          ))}
        </div>
      ) : null}

      {payment ? <PaymentReceipt payment={payment} /> : null}

      <CheckoutActionBar
        isSubmitting={isSubmitting}
        disabled={loading || !order}
        totalLabel={order ? formatUsd(order.amountCents) : undefined}
        onPlaceOrder={() => {
          void handlePlaceOrder();
        }}
        onCancel={() => {
          if (typeof window !== "undefined") {
            window.location.assign("/");
          }
        }}
      />
    </div>
  );
}
