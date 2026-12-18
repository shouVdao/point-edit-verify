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
} from "../../shared/domain-types.js";

/** Tables available to repositories. Every table is keyed by its primary id. */
export interface DbTables {
  orders: Order;
  payments: PaymentRecord;
  inventoryItems: InventoryItem;
  reservations: ReservationRecord;
  restocks: RestockRecord;
  invoices: Invoice;
  refunds: RefundRecord;
  outbox: OutboxMessage;
  notifications: NotificationRecord;
}

export type TableName = keyof DbTables;

/** Opaque point-in-time copy used by the unit of work to roll back. */
export type DbSnapshot = Map<TableName, Map<string, unknown>>;

/**
 * Small deterministic in-memory database shared by every repository and store.
 * All state lives here so a single snapshot/restore covers multi-domain writes.
 */
export class InMemoryDb {
  private readonly tables: Map<TableName, Map<string, unknown>> = new Map();

  collection<K extends TableName>(name: K): Map<string, DbTables[K]> {
    let table = this.tables.get(name);
    if (!table) {
      table = new Map<string, unknown>();
      this.tables.set(name, table);
    }
    return table as Map<string, DbTables[K]>;
  }

  snapshot(): DbSnapshot {
    return structuredClone(this.tables);
  }

  restore(snapshot: DbSnapshot): void {
    this.tables.clear();
    for (const [name, rows] of snapshot) {
      this.tables.set(name, new Map(rows));
    }
  }

  reset(): void {
    this.tables.clear();
  }

  tableNames(): TableName[] {
    return [...this.tables.keys()];
  }
}
