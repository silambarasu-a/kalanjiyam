/**
 * Electricity meter readings. A plain meter has one register; a rooftop
 * solar connection on a bidirectional (net) meter has two — IMPORT (units
 * drawn from the grid) and EXPORT (units the panels fed into it) — and the
 * board bills the difference.
 */

const round3 = (n: number) => Math.round(n * 1000) / 1000;

/**
 * Units between two readings of one register; null unless both are known.
 * A current reading below the previous one (a replaced or rolled-over
 * meter) counts the difference, as it always has.
 */
export function unitsBetween(
  previous: number | null | undefined,
  current: number | null | undefined,
): number | null {
  if (previous == null || current == null) return null;
  if (!Number.isFinite(previous) || !Number.isFinite(current)) return null;
  return round3(Math.abs(current - previous));
}

/** Units billed on a net meter — import − export; below zero is a surplus. Null unless both are known. */
export function netUnits(
  imported: number | null | undefined,
  exported: number | null | undefined,
): number | null {
  if (imported == null || exported == null) return null;
  return round3(imported - exported);
}

/** "1,234.5" — a unit count, one decimal at most. */
export function fmtUnits(n: number): string {
  return n.toLocaleString("en-IN", { maximumFractionDigits: 1 });
}

/** A Prisma Decimal (or number) column as a number; null stays null. */
export function decimalOrNull(v: { toString(): string } | number | null | undefined): number | null {
  return v == null ? null : Number(v);
}
