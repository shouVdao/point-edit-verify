import type { OutboxMessage, OutboxStatus } from "../../shared/domain-types.js";
import type { InMemoryDb } from "./in-memory-db.js";

/**
 * Persistence port for transactional outbox rows. Messages are stored by id and
 * deduplicated by `eventKey`; delivery state is updated after dispatch.
 */
export interface OutboxStore {
  enqueue(message: OutboxMessage): OutboxMessage;
  getById(id: string): OutboxMessage | undefined;
  getByEventKey(eventKey: string): OutboxMessage | undefined;
  list(filter?: { status?: OutboxStatus }): OutboxMessage[];
  update(message: OutboxMessage): OutboxMessage;
}

/**
 * Database-backed outbox store. Methods close over the database (instead of
 * relying on `this`) so a caller may wrap or spy on individual methods, and so
 * a unit-of-work rollback restores enqueued rows together with other tables.
 */
export function createInMemoryOutboxStore(db: InMemoryDb): OutboxStore {
  const rows = () => db.collection("outbox");
  const sorted = (): OutboxMessage[] =>
    [...rows().values()].sort(
      (left, right) =>
        left.createdAt.localeCompare(right.createdAt) || left.id.localeCompare(right.id)
    );

  return {
    enqueue(message) {
      const existing = sorted().find((row) => row.eventKey === message.eventKey);
      if (existing) {
        return existing;
      }
      if (rows().has(message.id)) {
        throw new Error(`Outbox message id collision: ${message.id}`);
      }
      rows().set(message.id, message);
      return message;
    },
    getById(id) {
      return rows().get(id);
    },
    getByEventKey(eventKey) {
      return sorted().find((row) => row.eventKey === eventKey);
    },
    list(filter) {
      const all = sorted();
      return filter?.status ? all.filter((row) => row.status === filter.status) : all;
    },
    update(message) {
      if (!rows().has(message.id)) {
        throw new Error(`Unknown outbox message: ${message.id}`);
      }
      rows().set(message.id, message);
      return message;
    },
  };
}
