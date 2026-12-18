import type {
  InventoryItem,
  Invoice,
  NotificationRecord,
  Order,
  OutboxMessage,
  PaymentRecord,
  RefundRecord,
  ReservationRecord,
  RestockRecord,
} from "../shared/domain-types.js";
import { DEFAULT_FEE_RATE_BPS, priceInvoiceLines } from "./domains/billing/pricing.js";

/**
 * Snapshot of every table that `createApp({ seed })` can preload. Seed data is
 * plain JSON-compatible values so tests can build deterministic fixtures and
 * the dev server can show a populated console immediately.
 */
export interface SeedData {
  inventory?: InventoryItem[];
  orders?: Order[];
  payments?: PaymentRecord[];
  reservations?: ReservationRecord[];
  restocks?: RestockRecord[];
  invoices?: Invoice[];
  refunds?: RefundRecord[];
  outbox?: OutboxMessage[];
  notifications?: NotificationRecord[];
}

function buildInvoice(
  invoiceId: string,
  order: Pick<Order, "orderId" | "customerName" | "lines">,
  issuedAt: string
): Invoice {
  const totals = priceInvoiceLines(
    order.lines.map((line) => ({
      sku: line.sku,
      description: `${line.sku} x ${line.quantity}`,
      quantity: line.quantity,
      unitPriceCents: line.unitPriceCents,
    })),
    DEFAULT_FEE_RATE_BPS
  );
  return {
    invoiceId,
    orderId: order.orderId,
    customerName: order.customerName,
    currency: "USD",
    lines: totals.lines,
    subtotalCents: totals.subtotalCents,
    feeCents: totals.feeCents,
    totalCents: totals.totalCents,
    status: "ISSUED",
    issuedAt,
  };
}

/**
 * Deterministic demo data for `pnpm dev` and for manual exploration:
 * two orders waiting for checkout, one paid order with an invoice and a pending
 * refund, plus one delivered notification.
 */
export function defaultSeedData(): SeedData {
  const paidOrder: Order = {
    orderId: "ord-1003",
    customerName: "Linus Torvalds",
    lines: [{ sku: "SKU-STAND", quantity: 1, unitPriceCents: 7900 }],
    amountCents: 7900,
    status: "PAID",
    createdAt: "2026-02-08T14:00:00.000Z",
  };
  const paidAt = "2026-02-08T14:01:00.000Z";
  const deliveredAt = "2026-02-08T14:01:05.000Z";
  const paidEventKey = "order.paid:ord-1003";
  return {
    inventory: [
      { sku: "SKU-WIDGET", name: "Widget", stock: 24 },
      { sku: "SKU-GADGET", name: "Gadget", stock: 12 },
      { sku: "SKU-CABLE", name: "USB-C Cable", stock: 40 },
      { sku: "SKU-STAND", name: "Laptop Stand", stock: 8 },
    ],
    orders: [
      {
        orderId: "ord-1001",
        customerName: "Ada Lovelace",
        lines: [
          { sku: "SKU-WIDGET", quantity: 2, unitPriceCents: 4999 },
          { sku: "SKU-CABLE", quantity: 1, unitPriceCents: 1299 },
        ],
        amountCents: 11297,
        status: "PENDING",
        createdAt: "2026-02-10T08:15:00.000Z",
      },
      {
        orderId: "ord-1002",
        customerName: "Grace Hopper",
        lines: [{ sku: "SKU-GADGET", quantity: 1, unitPriceCents: 8900 }],
        amountCents: 8900,
        status: "PENDING",
        createdAt: "2026-02-10T08:20:00.000Z",
      },
      paidOrder,
    ],
    payments: [
      {
        paymentId: "pay-seed-1003",
        orderId: "ord-1003",
        amountCents: 7900,
        idempotencyKey: "seed-pay-1003",
        status: "SUCCEEDED",
        createdAt: paidAt,
        gatewayReference: "sandbox:ord-1003:seed-pay-1003",
      },
    ],
    reservations: [
      {
        reservationId: "res-seed-1003",
        orderId: "ord-1003",
        sku: "SKU-STAND",
        quantity: 1,
        idempotencyKey: "seed-pay-1003",
        status: "RESERVED",
        createdAt: paidAt,
      },
    ],
    invoices: [buildInvoice("inv-seed-1003", paidOrder, "2026-02-08T14:02:00.000Z")],
    refunds: [
      {
        refundId: "rf-2001",
        orderId: "ord-1003",
        paymentId: "pay-seed-1003",
        amountCents: 7900,
        reason: "Damaged item",
        status: "PENDING",
        requestedAt: "2026-02-09T10:30:00.000Z",
      },
    ],
    outbox: [
      {
        id: "ob-seed-1003",
        eventKey: paidEventKey,
        topic: "order.paid",
        title: "Payment received",
        body: "Payment for order ord-1003 was received.",
        payload: { orderId: "ord-1003", paymentId: "pay-seed-1003", amountCents: 7900 },
        status: "DELIVERED",
        attempts: 1,
        createdAt: paidAt,
        deliveredAt,
      },
    ],
    notifications: [
      {
        notificationId: "ntf-seed-1003",
        eventKey: paidEventKey,
        outboxId: "ob-seed-1003",
        topic: "order.paid",
        title: "Payment received",
        body: "Payment for order ord-1003 was received.",
        createdAt: deliveredAt,
      },
    ],
  };
}
