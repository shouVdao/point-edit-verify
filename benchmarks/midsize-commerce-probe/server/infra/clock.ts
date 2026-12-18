/** Injectable time source. Tests always pass a fixed clock. */
export interface Clock {
  now(): Date;
}

/** A clock frozen at one instant; every `now()` returns a fresh Date copy. */
export function fixedClock(instant: string | number | Date): Clock {
  const frozen = instant instanceof Date ? new Date(instant.getTime()) : new Date(instant);
  if (Number.isNaN(frozen.getTime())) {
    throw new RangeError("fixedClock received an invalid instant.");
  }
  return { now: () => new Date(frozen.getTime()) };
}

/**
 * Wall-clock source for long-running entry points only. Unit, invariant and
 * API tests must inject `fixedClock` so results are deterministic.
 */
export function createSystemClock(): Clock {
  return { now: () => new Date() };
}
