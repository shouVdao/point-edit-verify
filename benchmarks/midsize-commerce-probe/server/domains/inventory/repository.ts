import type {
  InventoryItem,
  ReservationRecord,
  RestockRecord,
} from "../../../shared/domain-types.js";
import type { InMemoryDb } from "../../infra/in-memory-db.js";
import { reservationIdentity } from "./reservation-policy.js";

export class InventoryRepository {
  constructor(private readonly db: InMemoryDb) {}

  private items() {
    return this.db.collection("inventoryItems");
  }

  private reservations() {
    return this.db.collection("reservations");
  }

  private restocks() {
    return this.db.collection("restocks");
  }

  findItem(sku: string): InventoryItem | undefined {
    return this.items().get(sku);
  }

  saveItem(item: InventoryItem): void {
    this.items().set(item.sku, item);
  }

  listItems(): InventoryItem[] {
    return [...this.items().values()].sort((left, right) => left.sku.localeCompare(right.sku));
  }

  findReservationByKey(idempotencyKey: string): ReservationRecord | undefined {
    for (const reservation of this.reservations().values()) {
      if (reservation.idempotencyKey === idempotencyKey) {
        return reservation;
      }
    }
    return undefined;
  }

  findReservation(orderId: string, sku: string): ReservationRecord | undefined {
    const identity = reservationIdentity(orderId, sku);
    for (const reservation of this.reservations().values()) {
      if (reservationIdentity(reservation.orderId, reservation.sku) === identity) {
        return reservation;
      }
    }
    return undefined;
  }

  saveReservation(reservation: ReservationRecord): void {
    this.reservations().set(reservation.reservationId, reservation);
  }

  listReservations(orderId?: string): ReservationRecord[] {
    const all = [...this.reservations().values()].sort(
      (left, right) =>
        left.createdAt.localeCompare(right.createdAt) ||
        left.reservationId.localeCompare(right.reservationId)
    );
    return orderId === undefined ? all : all.filter((reservation) => reservation.orderId === orderId);
  }

  findRestock(refundId: string, sku: string): RestockRecord | undefined {
    for (const restock of this.restocks().values()) {
      if (restock.refundId === refundId && restock.sku === sku) {
        return restock;
      }
    }
    return undefined;
  }

  saveRestock(restock: RestockRecord): void {
    this.restocks().set(restock.restockId, restock);
  }

  listRestocks(refundId?: string): RestockRecord[] {
    const all = [...this.restocks().values()].sort(
      (left, right) =>
        left.createdAt.localeCompare(right.createdAt) ||
        left.restockId.localeCompare(right.restockId)
    );
    return refundId === undefined ? all : all.filter((restock) => restock.refundId === refundId);
  }
}
