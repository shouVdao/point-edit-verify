import type { PayOrderResponse } from "../../../server/models.js";

export interface PayButtonProps {
  orderId: string;
  amount: number;
  idempotencyKey: string;
  onPaid?: (result: PayOrderResponse) => void;
}

export function PayButton({
  orderId,
  amount,
  idempotencyKey,
  onPaid,
}: PayButtonProps) {
  const handlePay = async () => {
    const res = await fetch(`/api/orders/${encodeURIComponent(orderId)}/pay`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ idempotencyKey, amount }),
    });
    if (res.ok && onPaid) {
      onPaid((await res.json()) as PayOrderResponse);
    }
  };

  return (
    <button
      id="checkout-pay-btn"
      className="px-4 py-2 bg-indigo-600 text-white rounded"
      onClick={() => void handlePay()}
    >
      Pay Order
    </button>
  );
}
