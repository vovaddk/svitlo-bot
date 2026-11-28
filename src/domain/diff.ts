import { dayKeyOf, minuteOfDay, type DayKey } from "../time/kyiv.ts";
import type { DaySchedule, DayStatus, Interval } from "./model.ts";
import { intervalsEqual } from "./normalize.ts";

/** What a single group experiences on a single day. */
export interface GroupDayState {
  status: Exclude<DayStatus, "waiting">;
  intervals: Interval[];
}

export interface GroupChange {
  day: DayKey;
  groupId: string;
  /** `published`: first schedule for that day; `changed`: an existing schedule was revised. */
  type: "published" | "changed";
  before: GroupDayState | null;
  after: GroupDayState;
}

export interface DiffResult {
  changes: GroupChange[];
  /** Days to persist for the region (past days dropped, known days never erased by "waiting"). */
  merged: DaySchedule[];
}

export function groupState(day: DaySchedule | undefined, groupId: string): GroupDayState | null {
  if (!day || day.status === "waiting") return null;
  if (day.status === "no_outages") return { status: "no_outages", intervals: [] };
  return { status: day.status, intervals: day.groups[groupId] ?? [] };
}

/**
 * Compares freshly parsed days against the stored ones and reports only changes
 * a subscriber would care about:
 *
 * - days in the past are ignored;
 * - for today, edits to time that has already passed are ignored;
 * - a source flipping a known day back to "waiting" (or dropping it) never
 *   erases what we already know: a source that shows one date at a time drops
 *   today's schedule from the page once tomorrow's is up;
 * - "no outages" and "schedule with no intervals for this group" are equivalent.
 */
export function diffSchedules(
  stored: readonly DaySchedule[],
  fresh: readonly DaySchedule[],
  nowMs: number,
): DiffResult {
  const today = dayKeyOf(nowMs);
  const nowMinute = minuteOfDay(nowMs);
  const oldByDay = new Map(stored.map((d) => [d.day, d]));
  const newByDay = new Map(fresh.map((d) => [d.day, d]));

  const changes: GroupChange[] = [];
  for (const [day, next] of newByDay) {
    if (day < today) continue;
    const prev = oldByDay.get(day);
    const groupIds = new Set([...Object.keys(next.groups), ...Object.keys(prev?.groups ?? {})]);
    for (const groupId of groupIds) {
      const after = groupState(next, groupId);
      if (!after) continue;
      const before = groupState(prev, groupId);
      const fromMinute = day === today ? nowMinute : 0;
      if (!before) {
        // Today's schedule first seen late in the day: only worth reporting if something is still ahead.
        const nothingAhead = after.status !== "emergency" && after.intervals.length > 0 && clipFrom(after.intervals, fromMinute).length === 0;
        if (!nothingAhead) changes.push({ day, groupId, type: "published", before: null, after });
        continue;
      }
      if (!statesEquivalent(before, after, fromMinute)) {
        changes.push({ day, groupId, type: "changed", before, after });
      }
    }
  }

  const merged: DaySchedule[] = [];
  const allDays = [...new Set([...oldByDay.keys(), ...newByDay.keys()])].filter((d) => d >= today).sort();
  for (const day of allDays) {
    const next = newByDay.get(day);
    const prev = oldByDay.get(day);
    if (next && next.status !== "waiting") merged.push(next);
    else if (prev) merged.push(prev);
    else if (next) merged.push(next);
  }
  return { changes, merged };
}

export function statesEquivalent(a: GroupDayState, b: GroupDayState, fromMinute = 0): boolean {
  const emergencyA = a.status === "emergency";
  const emergencyB = b.status === "emergency";
  if (emergencyA !== emergencyB) return false;
  return intervalsEqual(clipFrom(a.intervals, fromMinute), clipFrom(b.intervals, fromMinute));
}

export function clipFrom(intervals: readonly Interval[], fromMinute: number): Interval[] {
  return intervals
    .filter((iv) => iv.end > fromMinute)
    .map((iv) => ({ ...iv, start: Math.max(iv.start, fromMinute) }));
}
