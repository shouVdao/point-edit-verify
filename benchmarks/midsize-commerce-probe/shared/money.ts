import type { Cents } from "./domain-types.js";

/** Sums integer-cent values without floating point arithmetic. */
export function sumCents(values: readonly Cents[]): Cents {
  return values.reduce((total, value) => total + value, 0);
}

/**
 * Formats integer cents as a USD amount using plain integer arithmetic so the
 * output is identical on every runtime and locale.
 */
export function formatUsd(cents: Cents): string {
  const safe = Number.isFinite(cents) ? Math.round(cents) : 0;
  const sign = safe < 0 ? "-" : "";
  const absolute = Math.abs(safe);
  const major = Math.floor(absolute / 100);
  const minor = String(absolute % 100).padStart(2, "0");
  return `${sign}$${major}.${minor}`;
}

export function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}
