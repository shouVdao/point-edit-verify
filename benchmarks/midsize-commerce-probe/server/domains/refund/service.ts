import type {
  CreateRefundRequest,
  OutboxDeliveryResult,
  OutboxMessage,
  RefundCompletionResult,
  RefundRecord,
} from "../../../shared/domain-types.js";
import { DomainError } from "../../../shared/http.js";
import type { IdGenerator } from "../../../shared/ids.js";
import type { Clock } from "../../infra/clock.js";
import type { UnitOfWork } from "../../infra/unit-of-work.js";
import type { OrderRepository, PaymentRepository } from "../checkout/repository.js";
import type { InventoryService } from "../inventory/service.js";
import {
  buildRefundCompletedNotification,
  refundCompletedEventKey,
} from "../notifications/outbox.js";
import type { NotificationsService } from "../notifications/service.js";
import { assertCompletable, assertRefundAmount } from "./policy.js";
import type { RefundRepository } from "./repository.js";

export interface RefundServiceDeps {
  refunds: RefundRepository;
  orders: OrderRepository;
  payments: PaymentRepository;
  inventory: InventoryService;
  notifications: NotificationsService;
  uow: UnitOfWork;
  clock: Clock;
  ids: IdGenerator;
}

interface CompletionOutcome {
  replayed: boolean;
  restockedQuantity: number;
  outbox: OutboxMessage | null;
}

/**
 * Refund lifecycle.
 *
 * `completeRefund` runs three writes inside one unit of work: restock every
 * order line once for this refund id, mark the refund COMPLETED, and enqueue
 * the `refund.completed` outbox row. A failure in any step rolls all three
 * back. Only after that transaction commits is delivery attempted; delivery
 * failure leaves the completed refund and restock in place with the outbox row
 * PENDING for retry.
 */
export class RefundService {
  constructor(private readonly deps: RefundServiceDeps) {}

  createRefund(input: CreateRefundRequest): RefundRecord {
    const orderId = typeof input.orderId === "string" ? input.orderId.trim() : "";
    if (!orderId) {
      throw new DomainError("INVALID_REQUEST", "orderId must be a non-empty string.", 400);
    }
    const order = this.deps.orders.find(orderId);
    if (!order) {
      throw new DomainError("ORDER_NOT_FOUND", `Order ${orderId} was not found.`, 404);
    }
    if (order.status !== "PAID") {
      throw new DomainError(
        "ORDER_NOT_PAID",
        "Refunds can only be created for orders that have been paid.",
        409
      );
    }
    const payment = this.deps.payments.findByOrderId(orderId);
    if (!payment) {
      throw new DomainError(
        "PAYMENT_NOT_FOUND",
        `No captured payment exists for order ${orderId}.`,
        409
      );
    }
    const committedRefunds = this.deps.refunds
      .listForOrder(orderId)
      .filter((refund) => refund.status !== "CANCELLED")
      .reduce((total, refund) => total + refund.amountCents, 0);
    assertRefundAmount(input.amountCents, payment.amountCents, committedRefunds);
    const refund: RefundRecord = {
      refundId: this.deps.ids.next("refund"),
      orderId,
      paymentId: payment.paymentId,
      amountCents: input.amountCents,
      reason:
        typeof input.reason === "string" && input.reason.trim().length > 0
          ? input.reason.trim()
          : "Customer refund",
      status: "PENDING",
      requestedAt: this.deps.clock.now().toISOString(),
    };
    this.deps.refunds.save(refund);
    return refund;
  }

  getRefund(refundId: string): RefundRecord {
    const refund = this.deps.refunds.find(refundId);
    if (!refund) {
      throw new DomainError("REFUND_NOT_FOUND", `Refund ${refundId} was not found.`, 404);
    }
    return refund;
  }

  listRefunds(): RefundRecord[] {
    return this.deps.refunds.list();
  }

  async completeRefund(refundId: string): Promise<RefundCompletionResult> {
    const id = typeof refundId === "string" ? refundId.trim() : "";
    if (!id) {
      throw new DomainError("INVALID_REQUEST", "refundId is required.", 400);
    }

    // Durable state change and outbox write commit or roll back together.
    const outcome = await this.deps.uow.run(() => this.completeInTransaction(id));

    // Delivery happens strictly after commit. Failure is recorded on the row
    // and never rolls the refund or its restock back.
    let delivery: OutboxDeliveryResult | undefined;
    if (outcome.outbox && outcome.outbox.status === "PENDING") {
      delivery = await this.deps.notifications.dispatchMessage(outcome.outbox.id);
    }

    const refund = this.deps.refunds.find(id);
    if (!refund) {
      throw new DomainError("REFUND_NOT_FOUND", `Refund ${id} was not found.`, 404);
    }
    const eventKey = refundCompletedEventKey(id);
    const outbox = this.deps.notifications.findOutboxByEventKey(eventKey) ?? null;
    const notification =
      delivery?.notification ??
      (outbox?.status === "DELIVERED"
        ? this.deps.notifications
            .listNotifications()
            .find((candidate) => candidate.eventKey === eventKey)
        : undefined);
    return {
      refund,
      replayed: outcome.replayed,
      restockedQuantity: outcome.restockedQuantity,
      delivered: delivery?.delivered ?? outbox?.status === "DELIVERED",
      outbox,
      ...(notification ? { notification } : {}),
    };
  }

  private completeInTransaction(refundId: string): CompletionOutcome {
    const refund = this.deps.refunds.find(refundId);
    if (!refund) {
      throw new DomainError("REFUND_NOT_FOUND", `Refund ${refundId} was not found.`, 404);
    }
    const eventKey = refundCompletedEventKey(refundId);

    // A completed refund is never consumed twice: no second restock, no second
    // outbox row. The caller still gets the current delivery state.
    if (refund.status === "COMPLETED") {
      return {
        replayed: true,
        restockedQuantity: 0,
        outbox: this.deps.notifications.findOutboxByEventKey(eventKey) ?? null,
      };
    }
    assertCompletable(refund);

    const order = this.deps.orders.find(refund.orderId);
    if (!order) {
      throw new DomainError(
        "ORDER_NOT_FOUND",
        `Order ${refund.orderId} for refund ${refundId} was not found.`,
        409
      );
    }
    const payment = this.deps.payments.findByOrderId(refund.orderId);
    if (!payment || payment.paymentId !== refund.paymentId) {
      throw new DomainError(
        "PAYMENT_NOT_FOUND",
        `Payment ${refund.paymentId} for refund ${refundId} was not found.`,
        409
      );
    }
    if (refund.amountCents > payment.amountCents) {
      throw new DomainError(
        "REFUND_EXCEEDS_PAYMENT",
        `Refund ${refundId} exceeds its captured payment.`,
        409
      );
    }

    let restockedQuantity = 0;
    for (const line of order.lines) {
      const restock = this.deps.inventory.restock({
        refundId,
        orderId: order.orderId,
        sku: line.sku,
        quantity: line.quantity,
      });
      if (!restock.replayed) {
        restockedQuantity += line.quantity;
      }
    }

    const completed: RefundRecord = {
      ...refund,
      status: "COMPLETED",
      completedAt: this.deps.clock.now().toISOString(),
    };
    this.deps.refunds.save(completed);
    const outbox = this.deps.notifications.enqueue(buildRefundCompletedNotification(completed));
    return { replayed: false, restockedQuantity, outbox };
  }
}
