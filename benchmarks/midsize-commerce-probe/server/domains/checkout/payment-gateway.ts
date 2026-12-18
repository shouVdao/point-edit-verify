/** Input handed to the payment provider when capturing an order total. */
export interface PaymentCaptureInput {
  orderId: string;
  amountCents: number;
  idempotencyKey: string;
}

export interface PaymentCapture {
  /** Provider-side reference for the successful capture. */
  reference: string;
}

/**
 * Payment provider port. A capture either resolves with a reference (or
 * nothing) or throws/rejects to signal a declined or timed-out payment.
 * Implementations must never be called more than once per successful order
 * payment; callers may inject a counting/failing implementation in tests.
 */
export interface PaymentGateway {
  capture(input: PaymentCaptureInput): Promise<PaymentCapture | void> | PaymentCapture | void;
}

/**
 * Deterministic sandbox provider used by the dev server and default wiring. It
 * never touches the network and succeeds for every non-empty idempotency key.
 */
export function createSandboxPaymentGateway(): PaymentGateway {
  return {
    capture(input) {
      if (!input.idempotencyKey) {
        throw new Error("Sandbox gateway requires an idempotency key.");
      }
      return { reference: `sandbox:${input.orderId}:${input.idempotencyKey}` };
    },
  };
}
