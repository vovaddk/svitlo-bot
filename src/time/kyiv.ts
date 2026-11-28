import { DateTime } from "luxon";

/**
 * All schedule data is published in Kyiv wall-clock time. These helpers are the
 * only place that converts between wall-clock "minute of day" values and real
 * instants, so DST handling lives in one spot.
 */
export const KYIV_ZONE = "Europe/Kyiv";

export const MINUTES_PER_DAY = 24 * 60;

/** A calendar day in Kyiv, formatted YYYY-MM-DD. */
export type DayKey = string;

export function kyivNow(nowMs: number): DateTime {
  return DateTime.fromMillis(nowMs, { zone: KYIV_ZONE });
}

export function dayKeyOf(nowMs: number): DayKey {
  return kyivNow(nowMs).toISODate() ?? fail("invalid instant");
}

export function addDays(day: DayKey, n: number): DayKey {
  return parseDay(day).plus({ days: n }).toISODate() ?? fail(`invalid day ${day}`);
}

export function parseDay(day: DayKey): DateTime {
  const dt = DateTime.fromISO(day, { zone: KYIV_ZONE });
  if (!dt.isValid || !/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new Error(`Invalid day key: ${day}`);
  return dt.startOf("day");
}

/** Number of whole days from `a` to `b` (b - a). */
export function daysBetween(a: DayKey, b: DayKey): number {
  return Math.round(parseDay(b).diff(parseDay(a), "days").days);
}

/**
 * Converts a wall-clock minute of `day` (0..1440) to epoch milliseconds.
 *
 * - 1440 means 24:00, i.e. midnight at the start of the next day.
 * - Wall-clock times that do not exist (spring-forward gap, 03:00–03:59 on the
 *   last Sunday of March) resolve to the first instant after the gap (04:00).
 * - Ambiguous wall-clock times (fall-back, 03:00–03:59 on the last Sunday of
 *   October happen twice) resolve to the earlier occurrence (summer time).
 */
export function wallClockToInstant(day: DayKey, minute: number): number {
  if (!Number.isInteger(minute) || minute < 0 || minute > MINUTES_PER_DAY) {
    throw new Error(`Minute out of range: ${minute}`);
  }
  if (minute === MINUTES_PER_DAY) return parseDay(addDays(day, 1)).toMillis();
  const base = parseDay(day);
  const hour = Math.floor(minute / 60);
  const min = minute % 60;
  const requested = base.set({ hour, minute: min, second: 0, millisecond: 0 });
  // Luxon shifts non-existent times forward by the gap length, which keeps the
  // minute (03:30 -> 04:30). We want "first instant after the gap" semantics,
  // so clamp to the gap end instead.
  if (requested.hour !== hour || requested.minute !== min) {
    let probe = base.set({ hour, minute: 0 });
    while (probe.hour === hour) probe = probe.plus({ minutes: 1 });
    return probe.startOf("hour").toMillis();
  }
  return requested.toMillis();
}

/** Minute of the Kyiv wall-clock day for an instant. */
export function minuteOfDay(ms: number): number {
  const dt = kyivNow(ms);
  return dt.hour * 60 + dt.minute;
}

/** Length of a Kyiv calendar day in real minutes (1380, 1440 or 1500). */
export function realDayLengthMinutes(day: DayKey): number {
  return (wallClockToInstant(day, MINUTES_PER_DAY) - wallClockToInstant(day, 0)) / 60_000;
}

export function formatMinute(minute: number): string {
  const h = Math.floor(minute / 60);
  const m = minute % 60;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
}

export function formatInstantTime(ms: number): string {
  return kyivNow(ms).toFormat("HH:mm");
}

/** Parses "HH:MM" (allowing "24:00") into a minute of day. */
export function parseHhMm(text: string): number {
  const m = /^(\d{1,2}):(\d{2})$/.exec(text.trim());
  if (!m) throw new Error(`Bad time: ${text}`);
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h > 24 || min > 59 || (h === 24 && min !== 0)) throw new Error(`Bad time: ${text}`);
  return h * 60 + min;
}

/** Parses "DD.MM.YYYY" into a day key. */
export function parseDottedDate(text: string): DayKey {
  const m = /(\d{2})\.(\d{2})\.(\d{4})/.exec(text);
  if (!m) throw new Error(`No DD.MM.YYYY date in: ${text}`);
  const key = `${m[3]}-${m[2]}-${m[1]}`;
  parseDay(key);
  return key;
}

const UK_MONTHS_GENITIVE = [
  "січня",
  "лютого",
  "березня",
  "квітня",
  "травня",
  "червня",
  "липня",
  "серпня",
  "вересня",
  "жовтня",
  "листопада",
  "грудня",
];

/**
 * Parses a Ukrainian date like "28 листопада" (no year) or "28.11.2026".
 * Without a year, picks the year that puts the date closest to `referenceMs`
 * (so "1 січня" written on 31 December means next year).
 */
export function parseUkrainianDate(text: string, referenceMs: number): DayKey | null {
  const dotted = /(\d{2})\.(\d{2})\.(\d{4})/.exec(text);
  if (dotted) return parseDottedDate(dotted[0]);
  const m = new RegExp(`(\\d{1,2})(?:\\s|&nbsp;|\\u00a0)+(${UK_MONTHS_GENITIVE.join("|")})`, "iu").exec(text);
  if (!m) return null;
  const day = Number(m[1]);
  const month = UK_MONTHS_GENITIVE.indexOf((m[2] ?? "").toLowerCase()) + 1;
  const refYear = kyivNow(referenceMs).year;
  let best: DayKey | null = null;
  let bestDistance = Infinity;
  for (const year of [refYear - 1, refYear, refYear + 1]) {
    const dt = DateTime.fromObject({ year, month, day }, { zone: KYIV_ZONE });
    if (!dt.isValid) continue;
    const distance = Math.abs(dt.toMillis() - referenceMs);
    if (distance < bestDistance) {
      bestDistance = distance;
      best = dt.toISODate();
    }
  }
  return best;
}

/** Parses a local timestamp without offset ("2026-11-27T20:42:00") as Kyiv time. */
export function parseKyivLocal(text: string): number {
  const dt = DateTime.fromISO(text, { zone: KYIV_ZONE });
  if (!dt.isValid) throw new Error(`Bad timestamp: ${text}`);
  return dt.toMillis();
}

function fail(msg: string): never {
  throw new Error(msg);
}
