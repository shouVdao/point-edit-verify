import type {
  InventoryItem,
  ReservationRecord,
  ReserveInventoryRequest,
  ReserveInventoryResponse,
  RestockInventoryRequest,
  RestockInventoryResponse,
  RestockRecord,
} from "../../../shared/domain-types.js";
import { DomainError } from "../../../shared/http.js";
import type { IdGenerator } from "../../../shared/ids.js";
import type { Clock } from "../../infra/clock.js";
import type { InventoryRepository } from "./repository.js";
import { assertReservableQuantity, canReserve } from "./reservation-policy.js";

export interface InventoryServiceDeps {
  repository: InventoryRepository;
  clock: Clock;
  ids: IdGenerator;
}

function requireText(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new DomainError("INVALID_REQUEST", `${field} must be a non-empty string.`, 400);
  }
  return value.trim();
}

/**
 * Stock ledger. Reserving stock is idempotent per order line `(orderId, sku)`
 * regardless of which idempotency key a retry carries; restocking is
 * idempotent per `(refundId, sku)`. Both operations are synchronous, so two
 * calls in the same tick cannot interleave between the stock check and the
 * stock update.
 */
export class InventoryService {
  constructor(private readonly deps: InventoryServiceDeps) {}

  seedStock(items: ReadonlyArray<{ sku: string; name?: string; stock: number }>): void {
    for (const item of items) {
      const sku = requireText(item.sku, "sku");
      if (!Number.isInteger(item.stock) || item.stock < 0) {
        throw new DomainError("INVALID_STOCK", `stock for ${sku} must be a non-negative integer.`, 400);
      }
      this.deps.repository.saveItem({ sku, name: item.name ?? sku, stock: item.stock });
    }
  }

  findItem(sku: string): InventoryItem | undefined {
    return this.deps.repository.findItem(sku);
  }

  getItem(sku: string): InventoryItem {
    const item = this.deps.repository.findItem(sku);
    if (!item) {
      throw new DomainError("SKU_NOT_FOUND", `Unknown SKU ${sku}.`, 404);
    }
    return item;
  }

  getStock(sku: string): number {
    return this.getItem(sku).stock;
  }

  listItems(): InventoryItem[] {
    return this.deps.repository.listItems();
  }

  findReservation(orderId: string, sku: string): ReservationRecord | undefined {
    return this.deps.repository.findReservation(orderId, sku);
  }

  listReservations(orderId?: string): ReservationRecord[] {
    return this.deps.repository.listReservations(orderId);
  }

  listRestocks(refundId?: string): RestockRecord[] {
    return this.deps.repository.listRestocks(refundId);
  }

  reserve(input: ReserveInventoryRequest): ReserveInventoryResponse {
    const orderId = requireText(input.orderId, "orderId");
    const sku = requireText(input.sku, "sku");
    const idempotencyKey = requireText(input.idempotencyKey, "idempotencyKey");
    assertReservableQuantity(input.quantity);

    // One reservation per order line (orderId, sku), whatever idempotency key
    // a retry carried. The key is recorded for audit but is not the identity:
    // a multi-line order shares one payment key across its lines, and a retry
    // after a gateway timeout uses a new key for the same order line.
    const existingForOrderLine = this.deps.repository.findReservation(orderId, sku);
    if (existingForOrderLine) {
      return {
        reservation: existingForOrderLine,
        remainingStock: this.deps.repository.findItem(sku)?.stock ?? 0,
        replayed: true,
      };
    }

    const item = this.deps.repository.findItem(sku);
    if (!item) {
      throw new DomainError("SKU_NOT_FOUND", `Unknown SKU ${sku}.`, 404);
    }
    if (!canReserve(item.stock, input.quantity)) {
      throw new DomainError(
        "INSUFFICIENT_STOCK",
        `Only ${item.stock} unit(s) of ${sku} available.`,
        409,
        { sku, available: item.stock, requested: input.quantity }
      );
    }

    const updatedItem: InventoryItem = { ...item, stock: item.stock - input.quantity };
    this.deps.repository.saveItem(updatedItem);
    const reservation: ReservationRecord = {
      reservationId: this.deps.ids.next("reservation"),
      orderId,
      sku,
      quantity: input.quantity,
      idempotencyKey,
      status: "RESERVED",
      createdAt: this.deps.clock.now().toISOString(),
    };
    this.deps.repository.saveReservation(reservation);
    return { reservation, remainingStock: updatedItem.stock, replayed: false };
  }

  restock(input: RestockInventoryRequest): RestockInventoryResponse {
    const refundId = requireText(input.refundId, "refundId");
    const orderId = requireText(input.orderId, "orderId");
    const sku = requireText(input.sku, "sku");
    assertReservableQuantity(input.quantity);

    // A refund restocks each order line at most once, even when completion is
    // retried or two completion requests race.
    const existing = this.deps.repository.findRestock(refundId, sku);
    if (existing) {
      return {
        restock: existing,
        remainingStock: this.deps.repository.findItem(sku)?.stock ?? 0,
        replayed: true,
      };
    }

    const item = this.deps.repository.findItem(sku);
    if (!item) {
      throw new DomainError("SKU_NOT_FOUND", `Unknown SKU ${sku}.`, 404);
    }
    const updatedItem: InventoryItem = { ...item, stock: item.stock + input.quantity };
    this.deps.repository.saveItem(updatedItem);

    const reservation = this.deps.repository.findReservation(orderId, sku);
    if (reservation && reservation.status === "RESERVED") {
      this.deps.repository.saveReservation({ ...reservation, status: "RESTOCKED" });
    }

    const restock: RestockRecord = {
      restockId: this.deps.ids.next("restock"),
      refundId,
      orderId,
      sku,
      quantity: input.quantity,
      createdAt: this.deps.clock.now().toISOString(),
    };
    this.deps.repository.saveRestock(restock);
    return { restock, remainingStock: updatedItem.stock, replayed: false };
  }
}
