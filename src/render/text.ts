import { escapeHtml, t } from "../bot/i18n.ts";
import type { Lang } from "../db/repo.ts";
import type { DaySchedule, Interval } from "../domain/model.ts";
import { totalMinutes } from "../domain/normalize.ts";
import { DateTime } from "luxon";
import { formatInstantTime, formatMinute, KYIV_ZONE, kyivNow, parseDay, type DayKey } from "../time/kyiv.ts";
import type { OutageBlock } from "../scheduler/planner.ts";

export function formatDayTitle(day: DayKey, lang: Lang): string {
  const s = parseDay(day).setLocale(lang === "uk" ? "uk" : "en-GB").toFormat("cccc, d MMMM");
  return s.charAt(0).toUpperCase() + s.slice(1);
}

export function formatShortDay(day: DayKey, lang: Lang): string {
  return parseDay(day).setLocale(lang === "uk" ? "uk" : "en-GB").toFormat("ccc, dd.MM");
}

export function formatRange(iv: Pick<Interval, "start" | "end">): string {
  return `${formatMinute(iv.start)}–${formatMinute(iv.end)}`;
}

export function formatDuration(minutes: number, lang: Lang): string {
  return t(lang).hoursMinutes(Math.floor(minutes / 60), minutes % 60);
}

export interface ScheduleTextInput {
  lang: Lang;
  label: string;
  groupId: string;
  regionName: string;
  sourceName: string;
  day: DayKey;
  schedule: DaySchedule | undefined;
  stale?: boolean;
}

/** Plain-text (HTML parse mode) rendering of one group's schedule for one day. */
export function renderScheduleText(input: ScheduleTextInput): string {
  const s = t(input.lang);
  const lines: string[] = [
    `⚡️ <b>${escapeHtml(input.label)}</b> · ${s.group} ${input.groupId}`,
    escapeHtml(input.regionName),
    `<b>${formatDayTitle(input.day, input.lang)}</b>`,
    "",
  ];
  lines.push(...renderIntervalsBlock(input.schedule, input.groupId, input.lang));
  if (input.schedule?.sourceUpdatedAt) {
    lines.push("", `<i>${s.updated(escapeHtml(formatSourceTime(input.schedule.sourceUpdatedAt)), input.sourceName)}</i>`);
  } else {
    lines.push("", `<i>${s.updated("—", input.sourceName)}</i>`);
  }
  if (input.stale) lines.push(s.dataStale);
  return lines.join("\n");
}

export function renderIntervalsBlock(schedule: DaySchedule | undefined, groupId: string, lang: Lang): string[] {
  const s = t(lang);
  if (!schedule) return [s.unknownDay];
  if (schedule.status === "waiting") return [s.waiting];
  if (schedule.status === "no_outages") return [s.noOutages];
  const ivs = schedule.groups[groupId] ?? [];
  const lines: string[] = [];
  if (schedule.status === "emergency") lines.push(s.emergency);
  if (ivs.length === 0) {
    if (schedule.status === "schedule") lines.push(s.noOutages);
    return lines;
  }
  for (const iv of ivs) {
    lines.push(iv.kind === "definite" ? `🔴 ${formatRange(iv)}` : `🟡 ${formatRange(iv)} (${s.possible})`);
  }
  const definite = totalMinutes(ivs, "definite");
  lines.push("", s.totalOff(formatDuration(definite, lang)));
  return lines;
}

/** Sources report "as of" in different shapes: ISO timestamps or "HH:MM DD.MM.YYYY". */
export function formatSourceTime(raw: string): string {
  if (/^\d{4}-\d{2}-\d{2}T/.test(raw)) {
    // Timestamps without an offset ("2026-11-27T20:42:00") are Kyiv local time,
    // regardless of the server's own time zone.
    const dt = DateTime.fromISO(raw, { zone: KYIV_ZONE });
    if (dt.isValid) return dt.toFormat("HH:mm dd.MM");
  }
  return raw;
}

/** "14:30–18:00", or "22:00–02:00 (tomorrow)" for blocks crossing midnight. */
export function formatBlockRange(block: Pick<OutageBlock, "start" | "end">, lang: Lang): string {
  const startDay = kyivNow(block.start).toISODate();
  const lastDay = kyivNow(block.end - 1).toISODate();
  let end = formatInstantTime(block.end);
  if (end === "00:00") end = "24:00";
  return `${formatInstantTime(block.start)}–${end}${startDay !== lastDay ? ` ${t(lang).untilTomorrow}` : ""}`;
}
