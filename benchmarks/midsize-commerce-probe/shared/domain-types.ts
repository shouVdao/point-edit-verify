/**
 * Shared domain vocabulary for the commerce probe.
 *
 * Every monetary value is an integer number of cents (USD) and every timestamp
 * is an ISO-8601 UTC string produced by the injected clock. HTTP responses,
 * services, repositories and UI components all speak these types.
 */
export type Cents = number;

// ---------------------------------------------------------------------------
// Checkout & payments
// ---------------------------------------------------------------------------

export type OrderStatus = "PENDING" | "PAID";

export interface OrderLine {
  sku: string;
  quantity: number;
  unitPriceCents: Cents;
}

export interface Order {
  orderId: string;
  customerName: string;
  lines: OrderLine[];
  amountCents: Cents;
  status: OrderStatus;
  createdAt: string;
}

export interface CreateOrderRequest {
  orderId?: string;
  customerName: string;
  lines: OrderLine[];
}

export interface OrderListResponse {
  orders: Order[];
}

export interface PayOrderRequest {
  idempotencyKey: string;
  amountCents?: Cents;
}

export interface PaymentRecord {
  paymentId: string;
  orderId: string;
  amountCents: Cents;
  idempotencyKey: string;
  status: "SUCCEEDED";
  createdAt: string;
  gatewayReference: string | null;
}

/** Success body of `POST /api/orders/{orderId}/pay`. */
export interface PayOrderResponse {
  paymentId: string;
  orderId: string;
  status: "PAID";
  amountCents: Cents;
  /** Stock left for the first order line; single-line orders have one SKU. */
  remainingStock: number;
  /** Stock left for every SKU on the order. */
  stockBySku: Record<string, number>;
  replayed: boolean;
}

// ---------------------------------------------------------------------------
// Inventory
// ---------------------------------------------------------------------------

export interface InventoryItem {
  sku: string;
  name: string;
  stock: number;
}

export type ReservationStatus = "RESERVED" | "RESTOCKED";

export interface ReservationRecord {
  reservationId: string;
  orderId: string;
  sku: string;
  quantity: number;
  idempotencyKey: string;
  status: ReservationStatus;
  createdAt: string;
}

export interface RestockRecord {
  restockId: string;
  refundId: string;
  orderId: string;
  sku: string;
  quantity: number;
  createdAt: string;
}

export interface InventoryListResponse {
  items: InventoryItem[];
}

export interface InventoryItemResponse extends InventoryItem {
  reservations: ReservationRecord[];
}

export interface ReserveInventoryRequest {
  orderId: string;
  sku: string;
  quantity: number;
  idempotencyKey: string;
}

export interface ReserveInventoryResponse {
  reservation: ReservationRecord;
  remainingStock: number;
  replayed: boolean;
}

export interface RestockInventoryRequest {
  refundId: string;
  orderId: string;
  sku: string;
  quantity: number;
}

export interface RestockInventoryResponse {
  restock: RestockRecord;
  remainingStock: number;
  replayed: boolean;
}

// ---------------------------------------------------------------------------
// Billing
// ---------------------------------------------------------------------------

export type InvoiceStatus = "ISSUED";

export interface InvoiceLine {
  sku: string;
  description: string;
  quantity: number;
  unitPriceCents: Cents;
  amountCents: Cents;
  feeRateBps: number;
  feeCents: Cents;
}

export interface Invoice {
  invoiceId: string;
  orderId: string;
  customerName: string;
  currency: "USD";
  lines: InvoiceLine[];
  subtotalCents: Cents;
  feeCents: Cents;
  totalCents: Cents;
  status: InvoiceStatus;
  issuedAt: string;
}

export interface IssueInvoiceRequest {
  orderId: string;
}

export interface IssueInvoiceResponse {
  invoice: Invoice;
  replayed: boolean;
}

export interface InvoiceListResponse {
  invoices: Invoice[];
}

// ---------------------------------------------------------------------------
// Refunds
// ---------------------------------------------------------------------------

export type RefundStatus = "PENDING" | "COMPLETED" | "CANCELLED";

export interface RefundRecord {
  refundId: string;
  orderId: string;
  paymentId: string;
  amountCents: Cents;
  reason: string;
  status: RefundStatus;
  requestedAt: string;
  completedAt?: string;
}

export interface CreateRefundRequest {
  orderId: string;
  amountCents: Cents;
  reason?: string;
}

export interface RefundListResponse {
  refunds: RefundRecord[];
}

/** Result of `POST /api/refunds/{refundId}/complete` and the refund service. */
export interface RefundCompletionResult {
  refund: RefundRecord;
  replayed: boolean;
  /** Units added back to stock by this call; `0` for an idempotent replay. */
  restockedQuantity: number;
  /** Whether the `refund.completed` outbox message has been delivered. */
  delivered: boolean;
  /** Current outbox row for `refund.completed:<refundId>`, when one exists. */
  outbox: OutboxMessage | null;
  notification?: NotificationRecord;
}

// ---------------------------------------------------------------------------
// Notifications & outbox
// ---------------------------------------------------------------------------

export type OutboxStatus = "PENDING" | "DELIVERED";

export interface OutboxMessage {
  id: string;
  eventKey: string;
  topic: string;
  title: string;
  body: string;
  payload: Record<string, unknown>;
  status: OutboxStatus;
  attempts: number;
  createdAt: string;
  deliveredAt?: string;
  lastError?: string;
}

export interface NotificationRecord {
  notificationId: string;
  eventKey: string;
  outboxId: string;
  topic: string;
  title: string;
  body: string;
  createdAt: string;
  readAt?: string | null;
}

export interface OutboxDeliveryResult {
  outbox: OutboxMessage;
  delivered: boolean;
  notification?: NotificationRecord;
  error?: string;
}

export interface NotificationListResponse {
  notifications: NotificationRecord[];
}

export interface OutboxListResponse {
  messages: OutboxMessage[];
}

export interface DispatchOutboxResponse {
  attempted: number;
  delivered: number;
  failed: number;
  results: OutboxDeliveryResult[];
}
