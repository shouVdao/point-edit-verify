/** Key/value record of completed idempotent operations. */
export interface IdempotencyStore<T = unknown> {
  get(key: string): T | undefined;
  set(key: string, value: T): void;
  has(key: string): boolean;
  delete(key: string): void;
  clear(): void;
}

export function createIdempotencyStore<T = unknown>(): IdempotencyStore<T> {
  const entries = new Map<string, T>();
  return {
    get: (key) => entries.get(key),
    set: (key, value) => {
      entries.set(key, value);
    },
    has: (key) => entries.has(key),
    delete: (key) => {
      entries.delete(key);
    },
    clear: () => entries.clear(),
  };
}
