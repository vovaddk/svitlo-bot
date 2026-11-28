import type { DayKey } from "../time/kyiv.ts";

/**
 * Normalized schedule model shared by every provider:
 *
 *   region -> day -> group (queue / sub-queue, e.g. "3.2") -> outage intervals
 *
 * Interval bounds are Kyiv wall-clock minutes of the day, `0 <= start < end <= 1440`.
 * Only outage time is stored; anything not covered by an interval means power is
 * expected to be on.
 */
export type OutageKind = "definite" | "possible";

export interface Interval {
  start: number;
  end: number;
  kind: OutageKind;
}

/**
 * - `schedule`: hourly schedule applies, groups contain the outage intervals.
 * - `no_outages`: the source explicitly says there are no outages this day.
 * - `waiting`: the day is announced but the schedule is not published yet.
 * - `emergency`: emergency shutdowns are in effect; published schedules do not apply.
 */
export type DayStatus = "schedule" | "no_outages" | "waiting" | "emergency";

export interface DaySchedule {
  day: DayKey;
  status: DayStatus;
  /** Group id -> sorted, non-overlapping intervals. */
  groups: Record<string, Interval[]>;
  /** Free-form "as of" timestamp reported by the source, if any. */
  sourceUpdatedAt?: string | undefined;
}

export interface RegionSchedule {
  regionId: string;
  days: DaySchedule[];
}

export interface LocalizedText {
  uk: string;
  en: string;
}

export interface RegionInfo {
  id: string;
  providerId: string;
  name: LocalizedText;
  /** Groups known to exist even before the first successful fetch (for onboarding). */
  defaultGroups: string[];
}

/** Sorts "1.1" < "1.2" < "2.1" < "10.1" and "1" < "2" < "10". */
export function compareGroupIds(a: string, b: string): number {
  const pa = a.split(".").map(Number);
  const pb = b.split(".").map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d;
  }
  return a.localeCompare(b);
}

export function sortedGroupIds(groups: Record<string, unknown>): string[] {
  return Object.keys(groups).sort(compareGroupIds);
}

export const GROUP_ID_RE = /^\d{1,2}(\.\d{1,2})?$/;
