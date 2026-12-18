import type {
  InventoryItem,
  Order,
  PayOrderRequest,
  PayOrderResponse,
  Payment,
} from "./models.js";

export class CheckoutError extends Error {
  readonly statusCode: number;
  readonly code: string;

  constructor(statusCode: number, code: string, message: string) {
    super(message);
    this.name = "CheckoutError";
    this.statusCode = statusCode;
    this.code = code;
  }
}

/**
 * Minimal in-memory checkout domain service enforcing the critical business invariant:
 * `inventory-deduct-once` — a given order may deduct inventory AT MOST ONCE even when
 * payment callbacks or user clicks retry with the same or a second idempotency key.
 */
export class CheckoutService {
  private readonly orders = new Map<string, Order>();
  private readonly inventory = new Map<string, InventoryItem>();
  private readonly paymentsByOrder = new Map<string, Payment>();
  private readonly paymentsByIdempotencyKey = new Map<string, Payment>();
  private seq = 0;

  seedInventory(item: InventoryItem): void {
    this.inventory.set(item.sku, { ...item });
  }

  seedOrder(order: Order): void {
    this.orders.set(order.orderId, { ...order });
  }

  getOrder(orderId: string): Order | undefined {
    const found = this.orders.get(orderId);
    return found ? { ...found } : undefined;
  }

  getStock(sku: string): number {
    return this.inventory.get(sku)?.availableStock ?? 0;
  }

  payOrder(orderId: string, req: PayOrderRequest): PayOrderResponse {
    if (!req.idempotencyKey || req.idempotencyKey.trim().length === 0) {
      throw new CheckoutError(
        400,
        "IDEMPOTENCY_KEY_REQUIRED",
        "idempotencyKey is required."
      );
    }

    const order = this.orders.get(orderId);
    if (!order) {
      throw new CheckoutError(404, "ORDER_NOT_FOUND", `Order "${orderId}" not found.`);
    }

    if (order.amount !== req.amount) {
      throw new CheckoutError(
        400,
        "AMOUNT_MISMATCH",
        `Expected amount ${order.amount}, received ${req.amount}.`
      );
    }

    // Idempotent replay by key OR already-paid order: NEVER deduct inventory a second time!
    const existingByKey = this.paymentsByIdempotencyKey.get(req.idempotencyKey);
    if (existingByKey && existingByKey.orderId === orderId) {
      return {
        paymentId: existingByKey.paymentId,
        orderId,
        status: "PAID",
        remainingStock: this.getStock(order.sku),
        replayed: true,
      };
    }

    const existingByOrder = this.paymentsByOrder.get(orderId);
    if (order.status === "PAID" && existingByOrder) {
      return {
        paymentId: existingByOrder.paymentId,
        orderId,
        status: "PAID",
        remainingStock: this.getStock(order.sku),
        replayed: true,
      };
    }

    if (order.status === "CANCELLED") {
      throw new CheckoutError(
        409,
        "ORDER_CANCELLED",
        `Order "${orderId}" was already cancelled.`
      );
    }

    const inv = this.inventory.get(order.sku);
    if (!inv || inv.availableStock < order.quantity) {
      throw new CheckoutError(
        409,
        "INSUFFICIENT_STOCK",
        `Insufficient stock for SKU "${order.sku}".`
      );
    }

    inv.availableStock -= order.quantity;
    order.status = "PAID";
    this.seq += 1;

    const payment: Payment = {
      paymentId: `pay_${this.seq}`,
      orderId,
      idempotencyKey: req.idempotencyKey,
      amount: req.amount,
      createdAt: new Date().toISOString(),
    };
    this.paymentsByOrder.set(orderId, payment);
    this.paymentsByIdempotencyKey.set(req.idempotencyKey, payment);

    return {
      paymentId: payment.paymentId,
      orderId,
      status: "PAID",
      remainingStock: inv.availableStock,
      replayed: false,
    };
  }
}
