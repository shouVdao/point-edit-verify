import type {
  CreateOrderRequest,
  Order,
  PayOrderRequest,
  PayOrderResponse,
  PaymentRecord,
} from "../../../shared/domain-types.js";
import { DomainError } from "../../../shared/http.js";
import type { IdGenerator } from "../../../shared/ids.js";
import type { Clock } from "../../infra/clock.js";
import type { IdempotencyStore } from "../../infra/idempotency-store.js";
import type { InventoryService } from "../inventory/service.js";
import type { PaymentGateway } from "./payment-gateway.js";
import { OrderRepository, PaymentRepository } from "./repository.js";
import { parseCreateOrderRequest, parsePayOrderRequest } from "./schemas.js";

export interface CheckoutServiceDeps {
  orders: OrderRepository;
  payments: PaymentRepository;
  inventory: InventoryService;
  paymentGateway: PaymentGateway;
  idempotency: IdempotencyStore<PayOrderResponse>;
  clock: Clock;
  ids: IdGenerator;
}

/**
 * The fields of a pay response that are stable across replays. `remainingStock`,
 * `stockBySku` and `replayed` are recomputed on every read; any other field of
 * `PayOrderResponse` (including future optional success fields) rides along
 * through the spread in `withCurrentStock`.
 */
type PayOrderBase = Omit<PayOrderResponse, "remainingStock" | "stockBySku" | "replayed">;

/**
 * Order and payment orchestration.
 *
 * A payment attempt reserves every order line first (the reservation itself is
 * idempotent per order line), then captures through the gateway, then records
 * the single successful payment for the order. Completed payments are replayed
 * for any later request; concurrent requests for the same order share the one
 * in-flight attempt so the gateway is never asked twice.
 */
export class CheckoutService {
  private readonly inFlight = new Map<string, Promise<PayOrderResponse>>();

  constructor(private readonly deps: CheckoutServiceDeps) {}

  createOrder(input: CreateOrderRequest): Order {
    const parsed = parseCreateOrderRequest(input);
    const orderId = parsed.orderId ?? this.deps.ids.next("order");
    if (this.deps.orders.find(orderId)) {
      throw new DomainError("ORDER_ALREADY_EXISTS", `Order ${orderId} already exists.`, 409);
    }
    const amountCents = parsed.lines.reduce(
      (total, line) => total + line.unitPriceCents * line.quantity,
      0
    );
    const order: Order = {
      orderId,
      customerName: parsed.customerName,
      lines: parsed.lines.map((line) => ({ ...line })),
      amountCents,
      status: "PENDING",
      createdAt: this.deps.clock.now().toISOString(),
    };
    this.deps.orders.save(order);
    return order;
  }

  getOrder(orderId: string): Order {
    const order = this.deps.orders.find(orderId);
    if (!order) {
      throw new DomainError("ORDER_NOT_FOUND", `Order ${orderId} was not found.`, 404);
    }
    return order;
  }

  listOrders(): Order[] {
    return this.deps.orders.list();
  }

  getPaymentByOrderId(orderId: string): PaymentRecord | undefined {
    return this.deps.payments.findByOrderId(orderId);
  }

  listPayments(): PaymentRecord[] {
    return this.deps.payments.list();
  }

  async payOrder(orderId: string, request: PayOrderRequest): Promise<PayOrderResponse> {
    if (typeof orderId !== "string" || orderId.trim().length === 0) {
      throw new DomainError("INVALID_REQUEST", "orderId is required.", 400);
    }
    const parsed = parsePayOrderRequest(request);
    const order = this.getOrder(orderId);
    if (parsed.amountCents !== undefined && parsed.amountCents !== order.amountCents) {
      throw new DomainError(
        "AMOUNT_MISMATCH",
        `Amount ${parsed.amountCents} does not match the order total ${order.amountCents}.`,
        409,
        { expectedAmountCents: order.amountCents }
      );
    }

    // 1. Completed payment for this order? Replay before touching any port.
    const replay = this.findCompletedReplay(order.orderId);
    if (replay) {
      return replay;
    }
    // 2. Another request for this order is already in flight: join it.
    const pending = this.inFlight.get(order.orderId);
    if (pending) {
      const result = await pending;
      return this.withCurrentStock(order.orderId, result, true);
    }
    // 3. First attempt for this order.
    const attempt = this.processPayment(order, parsed.idempotencyKey);
    this.inFlight.set(order.orderId, attempt);
    try {
      return await attempt;
    } finally {
      if (this.inFlight.get(order.orderId) === attempt) {
        this.inFlight.delete(order.orderId);
      }
    }
  }

  private completedKey(orderId: string): string {
    return `payment:order:${orderId}`;
  }

  private findCompletedReplay(orderId: string): PayOrderResponse | undefined {
    const cached = this.deps.idempotency.get(this.completedKey(orderId));
    if (cached) {
      return this.withCurrentStock(orderId, cached, true);
    }
    const payment = this.deps.payments.findByOrderId(orderId);
    if (!payment) {
      return undefined;
    }
    return this.withCurrentStock(
      orderId,
      {
        paymentId: payment.paymentId,
        orderId: payment.orderId,
        status: "PAID",
        amountCents: payment.amountCents,
      },
      true
    );
  }

  private withCurrentStock(orderId: string, base: PayOrderBase, replayed: boolean): PayOrderResponse {
    const order = this.deps.orders.find(orderId);
    const stockBySku: Record<string, number> = {};
    for (const line of order?.lines ?? []) {
      stockBySku[line.sku] = this.deps.inventory.findItem(line.sku)?.stock ?? 0;
    }
    const firstSku = order?.lines[0]?.sku;
    return {
      ...base,
      remainingStock: firstSku === undefined ? 0 : (stockBySku[firstSku] ?? 0),
      stockBySku,
      replayed,
    };
  }

  private async processPayment(order: Order, idempotencyKey: string): Promise<PayOrderResponse> {
    // Pre-flight every line so an insufficient second line cannot leave the
    // first line reserved. Existing reservations (from a failed attempt) skip
    // the stock check and are replayed by the inventory service.
    for (const line of order.lines) {
      if (this.deps.inventory.findReservation(order.orderId, line.sku)) {
        continue;
      }
      const item = this.deps.inventory.findItem(line.sku);
      if (!item) {
        throw new DomainError("SKU_NOT_FOUND", `Unknown SKU ${line.sku}.`, 404);
      }
      if (item.stock < line.quantity) {
        throw new DomainError(
          "INSUFFICIENT_STOCK",
          `Only ${item.stock} unit(s) of ${line.sku} available.`,
          409,
          { sku: line.sku, available: item.stock, requested: line.quantity }
        );
      }
    }

    for (const line of order.lines) {
      // A single-line order records the payment key as the reservation key.
      // A multi-line order shares that payment key, so each line receives a
      // derived key; the durable reservation identity stays (orderId, sku).
      const reservationKey =
        order.lines.length === 1 ? idempotencyKey : `${idempotencyKey}:${line.sku}`;
      this.deps.inventory.reserve({
        orderId: order.orderId,
        sku: line.sku,
        quantity: line.quantity,
        idempotencyKey: reservationKey,
      });
    }

    let gatewayReference: string | null = null;
    try {
      const capture = await this.deps.paymentGateway.capture({
        orderId: order.orderId,
        amountCents: order.amountCents,
        idempotencyKey,
      });
      gatewayReference = capture?.reference ?? null;
    } catch (error) {
      if (error instanceof DomainError) {
        throw error;
      }
      throw new DomainError(
        "PAYMENT_FAILED",
        `Payment capture failed for order ${order.orderId}.`,
        502
      );
    }

    const payment: PaymentRecord = {
      paymentId: this.deps.ids.next("payment"),
      orderId: order.orderId,
      amountCents: order.amountCents,
      idempotencyKey,
      status: "SUCCEEDED",
      createdAt: this.deps.clock.now().toISOString(),
      gatewayReference,
    };
    this.deps.payments.save(payment);
    this.deps.orders.save({ ...order, status: "PAID" });

    const response = this.withCurrentStock(
      order.orderId,
      {
        paymentId: payment.paymentId,
        orderId: payment.orderId,
        status: "PAID",
        amountCents: payment.amountCents,
      },
      false
    );
    this.deps.idempotency.set(this.completedKey(order.orderId), response);
    return response;
  }
}
