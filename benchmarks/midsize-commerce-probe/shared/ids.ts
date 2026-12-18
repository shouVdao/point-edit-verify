export type IdKind =
  | "order"
  | "payment"
  | "reservation"
  | "restock"
  | "invoice"
  | "refund"
  | "outbox"
  | "notification";

export interface IdGenerator {
  next(kind: IdKind): string;
}

const PREFIXES: Record<IdKind, string> = {
  order: "ord",
  payment: "pay",
  reservation: "res",
  restock: "rst",
  invoice: "inv",
  refund: "rf",
  outbox: "ob",
  notification: "ntf",
};

/**
 * Deterministic, test-friendly identifier source. Production entry points may
 * inject any other `IdGenerator`; tests inject this one so every run yields the
 * same ids (`pay-0001`, `rf-0001`, ...).
 */
export function createSequentialIdGenerator(): IdGenerator {
  const counters = new Map<IdKind, number>();
  return {
    next(kind: IdKind): string {
      const nextValue = (counters.get(kind) ?? 0) + 1;
      counters.set(kind, nextValue);
      return `${PREFIXES[kind]}-${String(nextValue).padStart(4, "0")}`;
    },
  };
}
