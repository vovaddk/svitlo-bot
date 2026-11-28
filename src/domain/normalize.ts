import { MINUTES_PER_DAY } from "../time/kyiv.ts";
import type { Interval, OutageKind } from "./model.ts";

/**
 * Sorts intervals and merges touching/overlapping ones of the same kind.
 * Overlaps between different kinds are resolved in favour of `definite`.
 */
export function normalizeIntervals(input: readonly Interval[]): Interval[] {
  for (const iv of input) assertInterval(iv);
  // Paint a minute grid: simple, obviously correct, and 1440 cells is cheap.
  const grid = new Array<OutageKind | null>(MINUTES_PER_DAY).fill(null);
  for (const iv of input) {
    for (let m = iv.start; m < iv.end; m++) {
      if (iv.kind === "definite" || grid[m] === null) grid[m] = iv.kind;
    }
  }
  return gridToIntervals(grid, 1);
}

/**
 * Converts a sequence of equally sized cells (e.g. 48 half-hours) into intervals.
 * `null` cells mean power is on.
 */
export function cellsToIntervals(cells: readonly (OutageKind | null)[]): Interval[] {
  if (cells.length === 0 || MINUTES_PER_DAY % cells.length !== 0) {
    throw new Error(`Cannot split a day into ${cells.length} cells`);
  }
  return gridToIntervals(cells, MINUTES_PER_DAY / cells.length);
}

function gridToIntervals(cells: readonly (OutageKind | null)[], cellMinutes: number): Interval[] {
  const out: Interval[] = [];
  let cur: Interval | null = null;
  for (let i = 0; i < cells.length; i++) {
    const kind = cells[i] ?? null;
    const start = i * cellMinutes;
    if (cur !== null && cur.kind === kind) {
      cur.end = start + cellMinutes;
      continue;
    }
    if (cur !== null) out.push(cur);
    cur = kind ? { start, end: start + cellMinutes, kind } : null;
  }
  if (cur !== null) out.push(cur);
  return out;
}

export function assertInterval(iv: Interval): void {
  const ok =
    Number.isInteger(iv.start) &&
    Number.isInteger(iv.end) &&
    iv.start >= 0 &&
    iv.end <= MINUTES_PER_DAY &&
    iv.start < iv.end &&
    (iv.kind === "definite" || iv.kind === "possible");
  if (!ok) throw new Error(`Invalid interval ${JSON.stringify(iv)}`);
}

export function totalMinutes(intervals: readonly Interval[], kind?: OutageKind): number {
  return intervals
    .filter((iv) => !kind || iv.kind === kind)
    .reduce((sum, iv) => sum + (iv.end - iv.start), 0);
}

export function intervalsEqual(a: readonly Interval[], b: readonly Interval[]): boolean {
  return (
    a.length === b.length &&
    a.every((iv, i) => {
      const o = b[i];
      return o !== undefined && iv.start === o.start && iv.end === o.end && iv.kind === o.kind;
    })
  );
}
