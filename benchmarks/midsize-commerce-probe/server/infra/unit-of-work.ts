import type { InMemoryDb } from "./in-memory-db.js";

/**
 * Transaction port. `run` executes `work` as one serialised unit: if it throws
 * or rejects, every table touched inside is restored to the snapshot taken
 * before the unit started. Concurrent callers queue behind each other, so a
 * second request observes the committed outcome of the first.
 */
export interface UnitOfWork {
  run<T>(work: () => T | Promise<T>): Promise<T>;
}

export function createUnitOfWork(db: InMemoryDb): UnitOfWork {
  let tail: Promise<void> = Promise.resolve();
  return {
    run<T>(work: () => T | Promise<T>): Promise<T> {
      const result = tail.then(async (): Promise<T> => {
        const snapshot = db.snapshot();
        try {
          return await work();
        } catch (error) {
          db.restore(snapshot);
          throw error;
        }
      });
      tail = result.then(
        () => undefined,
        () => undefined
      );
      return result;
    },
  };
}
