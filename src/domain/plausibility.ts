import { daysBetween, dayKeyOf, MINUTES_PER_DAY } from "../time/kyiv.ts";
import { GROUP_ID_RE, type DaySchedule } from "./model.ts";
import { assertInterval, totalMinutes } from "./normalize.ts";

export interface PlausibilityReport {
  /** Data must not be stored; the admin is alerted. */
  errors: string[];
  /** Data is stored, but something looks unusual and is logged / reported. */
  warnings: string[];
}

/**
 * Sanity checks that catch layout changes and half-broken pages before
 * subscribers see them. A parser that "succeeds" on a redesigned page usually
 * produces too few groups, dates far from today or garbage intervals.
 */
export function checkPlausibility(
  fresh: readonly DaySchedule[],
  previous: readonly DaySchedule[],
  nowMs: number,
): PlausibilityReport {
  const errors: string[] = [];
  const warnings: string[] = [];
  const today = dayKeyOf(nowMs);

  if (fresh.length === 0) errors.push("no days parsed");

  const seen = new Set<string>();
  for (const day of fresh) {
    if (seen.has(day.day)) errors.push(`${day.day}: duplicate day`);
    seen.add(day.day);

    const offset = daysBetween(today, day.day);
    if (offset < -1 || offset > 2) errors.push(`${day.day}: date is ${offset} days away from today`);

    const groupIds = Object.keys(day.groups);
    if (day.status === "schedule" && groupIds.length === 0) errors.push(`${day.day}: schedule without groups`);
    for (const g of groupIds) {
      if (!GROUP_ID_RE.test(g)) errors.push(`${day.day}: odd group id "${g}"`);
      const ivs = day.groups[g] ?? [];
      try {
        ivs.forEach(assertInterval);
      } catch (e) {
        errors.push(`${day.day}/${g}: ${(e as Error).message}`);
        continue;
      }
      for (let i = 1; i < ivs.length; i++) {
        const prev = ivs[i - 1];
        const cur = ivs[i];
        if (prev && cur && cur.start < prev.end) errors.push(`${day.day}/${g}: overlapping intervals`);
      }
      if (totalMinutes(ivs) >= MINUTES_PER_DAY && day.status === "schedule") {
        warnings.push(`${day.day}/${g}: outage covers the whole day`);
      }
    }

    // A sharp drop in the number of groups usually means the page layout changed.
    const prevSameDay = previous.find((p) => p.day === day.day && p.status === "schedule");
    const prevAny = prevSameDay ?? previous.find((p) => p.status === "schedule");
    if (day.status === "schedule" && prevAny) {
      const before = Object.keys(prevAny.groups).length;
      if (before > 0 && groupIds.length < before / 2) {
        errors.push(`${day.day}: group count dropped from ${before} to ${groupIds.length}`);
      }
    }
  }

  const scheduleDays = fresh.filter((d) => d.status === "schedule");
  if (scheduleDays.length > 0 && scheduleDays.every((d) => Object.values(d.groups).every((ivs) => ivs.length === 0))) {
    warnings.push("schedule status but no group has outages");
  }
  return { errors, warnings };
}
