import { escapeHtml, t } from "../bot/i18n.ts";
import type { Lang } from "../db/repo.ts";
import type { GroupDayState } from "../domain/diff.ts";
import type { DaySchedule } from "../domain/model.ts";
import { formatBlockRange, formatShortDay, renderIntervalsBlock } from "../render/text.ts";
import type { EventType, OutageBlock } from "../scheduler/planner.ts";
import { formatInstantTime, type DayKey } from "../time/kyiv.ts";

export interface EventPayload {
  type: EventType;
  subId: number;
  regionId: string;
  groupId: string;
  label: string;
  leadMin: number;
  block: OutageBlock;
}

export interface ChangePayload {
  subId: number;
  regionId: string;
  groupId: string;
  label: string;
  day: DayKey;
  change: "published" | "changed";
  before: GroupDayState | null;
  after: GroupDayState;
}

export interface AdminPayload {
  text: string;
}

/** Builds the notification text at delivery time, so the user's current language is used. */
export function eventMessage(p: EventPayload, lang: Lang, nowMs: number): string {
  const s = t(lang);
  const label = escapeHtml(p.label);
  if (p.type === "on") {
    const lead = Math.max(1, Math.round((p.block.end - nowMs) / 60_000));
    return s.onSoon(lead, label, p.groupId, formatInstantTime(p.block.end));
  }
  const range = formatBlockRange(p.block, lang);
  const possibleParts = p.block.parts.filter((x) => x.kind === "possible");
  const extra =
    p.block.definite && possibleParts.length > 0
      ? `\n${s.possiblePart(possibleParts.map((x) => formatBlockRange(x, lang)).join(", "))}`
      : "";
  const lead = Math.round((p.block.start - nowMs) / 60_000);
  if (lead < 2) return s.offNow(label, p.groupId, range) + extra;
  return (p.block.definite ? s.offSoon(lead, label, p.groupId, range) : s.offSoonPossible(lead, label, p.groupId, range)) + extra;
}

export function changeMessage(p: ChangePayload, lang: Lang): string {
  const s = t(lang);
  const dayText = formatShortDay(p.day, lang);
  const title = p.change === "published" ? s.publishedTitle(dayText) : s.changedTitle(dayText);
  const head = `${title}\n<b>${escapeHtml(p.label)}</b> · ${s.group} ${p.groupId}\n`;
  const block = (state: GroupDayState): string =>
    renderIntervalsBlock(stateAsDay(p.day, p.groupId, state), p.groupId, lang)
      .filter((l) => l !== "")
      .join("\n");
  if (p.change === "published" || !p.before) return `${head}\n${block(p.after)}`;
  return `${head}\n<b>${s.now}:</b>\n${block(p.after)}\n\n<s>${s.was}:</s>\n${block(p.before)}`;
}

function stateAsDay(day: DayKey, groupId: string, state: GroupDayState): DaySchedule {
  return { day, status: state.status, groups: { [groupId]: state.intervals } };
}

/** Quiet hours are a [start, end) window of minutes of day that may wrap midnight. */
export function inQuietHours(minute: number, start: number | null, end: number | null): boolean {
  if (start === null || end === null || start === end) return false;
  return start < end ? minute >= start && minute < end : minute >= start || minute < end;
}
