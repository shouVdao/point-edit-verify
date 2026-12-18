export type OrderStatus = "PENDING" | "PAID" | "CANCELLED";

export interface InventoryItem {
  sku: string;
  availableStock: number;
}

export interface Order {
  orderId: string;
  sku: string;
  quantity: number;
  amount: number;
  status: OrderStatus;
}

export interface Payment {
  paymentId: string;
  orderId: string;
  idempotencyKey: string;
  amount: number;
  createdAt: string;
}

export interface PayOrderRequest {
  idempotencyKey: string;
  amount: number;
}

export interface PayOrderResponse {
  paymentId: string;
  orderId: string;
  status: "PAID";
  remainingStock: number;
  replayed: boolean;
}
