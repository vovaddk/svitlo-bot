import { t } from "../bot/i18n.ts";
import type { Lang } from "../db/repo.ts";
import type { DaySchedule } from "../domain/model.ts";
import { totalMinutes } from "../domain/normalize.ts";
import { MINUTES_PER_DAY, type DayKey } from "../time/kyiv.ts";
import { formatDayTitle, formatDuration, formatRange, formatSourceTime } from "./text.ts";

export interface ScheduleImageInput {
  lang: Lang;
  label: string;
  groupId: string;
  regionName: string;
  sourceName: string;
  day: DayKey;
  schedule: DaySchedule | undefined;
  /** Minute of day to mark as "now" (only for today's image). */
  nowMinute?: number | undefined;
  botUsername?: string | undefined;
}

const W = 1080;
const PAD = 60;
const BAR_X = PAD;
const BAR_W = W - PAD * 2;
const FONT = "DejaVu Sans";

const C = {
  bg: "#f8fafc",
  card: "#ffffff",
  text: "#0f172a",
  muted: "#64748b",
  grid: "#e2e8f0",
  on: "#bbf7d0",
  onStroke: "#86efac",
  definite: "#dc2626",
  possible: "#f59e0b",
  now: "#0f172a",
  accent: "#facc15",
};

const xOf = (minute: number): number => BAR_X + (minute / MINUTES_PER_DAY) * BAR_W;

export function escapeXml(s: string): string {
  return s.replace(/[<>&"']/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;", "'": "&apos;" })[c] ?? c);
}

/** Renders one group's day as an SVG timeline (converted to PNG for Telegram). */
export function renderScheduleSvg(input: ScheduleImageInput): string {
  const s = t(input.lang);
  const sched = input.schedule;
  const ivs = sched && (sched.status === "schedule" || sched.status === "emergency") ? (sched.groups[input.groupId] ?? []) : [];

  const parts: string[] = [];
  const barY = 250;
  const barH = 96;

  // Header
  parts.push(
    `<rect x="0" y="0" width="${W}" height="8" fill="${C.accent}"/>`,
    text(PAD, 84, `${s.group} ${input.groupId} · ${input.label}`, 46, C.text, 700),
    text(PAD, 130, input.regionName, 26, C.muted),
    text(PAD, 190, formatDayTitle(input.day, input.lang), 34, C.text, 700),
  );

  // Timeline background: power on by default.
  parts.push(
    `<rect x="${BAR_X}" y="${barY}" width="${BAR_W}" height="${barH}" rx="14" fill="${C.on}" stroke="${C.onStroke}" stroke-width="2"/>`,
  );
  parts.push(
    `<defs><pattern id="hatch" width="14" height="14" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">` +
      `<rect width="14" height="14" fill="${C.possible}"/><rect width="6" height="14" fill="#fde68a"/></pattern>` +
      `<clipPath id="bar"><rect x="${BAR_X}" y="${barY}" width="${BAR_W}" height="${barH}" rx="14"/></clipPath></defs>`,
  );
  const fills = ivs.map((iv) => {
    const fill = iv.kind === "definite" ? C.definite : "url(#hatch)";
    return `<rect x="${xOf(iv.start).toFixed(1)}" y="${barY}" width="${(xOf(iv.end) - xOf(iv.start)).toFixed(1)}" height="${barH}" fill="${fill}"/>`;
  });
  parts.push(`<g clip-path="url(#bar)">${fills.join("")}</g>`);

  // Hour grid and labels
  for (let h = 0; h <= 24; h++) {
    const x = xOf(h * 60).toFixed(1);
    if (h > 0 && h < 24) {
      parts.push(`<line x1="${x}" y1="${barY}" x2="${x}" y2="${barY + barH}" stroke="#ffffff" stroke-opacity="0.55" stroke-width="1.5"/>`);
    }
    if (h % 2 === 0) {
      parts.push(text(Number(x), barY + barH + 34, String(h).padStart(2, "0"), 20, C.muted, 400, "middle"));
    }
  }

  // "Now" marker
  if (input.nowMinute !== undefined) {
    const x = xOf(input.nowMinute).toFixed(1);
    parts.push(
      `<line x1="${x}" y1="${barY - 14}" x2="${x}" y2="${barY + barH + 6}" stroke="${C.now}" stroke-width="4"/>`,
      `<circle cx="${x}" cy="${barY - 14}" r="7" fill="${C.now}"/>`,
    );
  }

  // Status / interval list
  let y = barY + barH + 96;
  const statusLine = statusText(sched, ivs.length, input.lang);
  if (statusLine) {
    parts.push(text(PAD, y, statusLine, 30, C.text, 700));
    y += 52;
  }
  // "(possible)" labels are wide; fall back to two columns so they never overlap.
  const cols = ivs.some((iv) => iv.kind === "possible") ? 2 : 3;
  const colW = (W - PAD * 2) / cols;
  ivs.forEach((iv, i) => {
    const col = i % cols;
    const row = Math.floor(i / cols);
    const x = PAD + col * colW;
    const yy = y + row * 52;
    const color = iv.kind === "definite" ? C.definite : C.possible;
    parts.push(
      `<rect x="${x}" y="${yy - 24}" width="26" height="26" rx="6" fill="${color}"/>`,
      text(x + 40, yy - 2, `${formatRange(iv)}${iv.kind === "possible" ? ` (${s.possible})` : ""}`, 28, C.text, 400),
    );
  });
  if (ivs.length > 0) {
    y += Math.ceil(ivs.length / cols) * 52 + 10;
    parts.push(text(PAD, y, s.totalOff(formatDuration(totalMinutes(ivs, "definite"), input.lang)), 28, C.muted));
    y += 30;
  }

  // Footer
  const footerY = y + 60;
  const updated = sched?.sourceUpdatedAt ? formatSourceTime(sched.sourceUpdatedAt) : "—";
  const unofficial = input.lang === "uk" ? "Неофіційно" : "Unofficial";
  parts.push(
    `<line x1="${PAD}" y1="${footerY - 36}" x2="${W - PAD}" y2="${footerY - 36}" stroke="${C.grid}" stroke-width="2"/>`,
    text(PAD, footerY, `${unofficial} · ${s.updated(updated, input.sourceName)}`, 20, C.muted),
  );
  if (input.botUsername) parts.push(text(W - PAD, footerY, `@${input.botUsername}`, 20, C.muted, 400, "end"));
  const H = footerY + 36;

  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">` +
    `<rect width="${W}" height="${H}" fill="${C.bg}"/>` +
    parts.join("") +
    `</svg>`
  );
}

function statusText(sched: DaySchedule | undefined, intervals: number, lang: Lang): string | null {
  const s = t(lang);
  const strip = (v: string): string => v.replace(/^\S+\s/u, ""); // drop the leading emoji, the font has none
  if (!sched) return strip(s.unknownDay);
  if (sched.status === "waiting") return strip(s.waiting);
  if (sched.status === "no_outages" || (sched.status === "schedule" && intervals === 0)) return strip(s.noOutages);
  if (sched.status === "emergency") return strip(s.emergency);
  return null;
}

function text(
  x: number,
  y: number,
  content: string,
  size: number,
  fill: string,
  weight = 400,
  anchor: "start" | "middle" | "end" = "start",
): string {
  return `<text x="${x}" y="${y}" font-family="${FONT}" font-size="${size}" font-weight="${weight}" fill="${fill}" text-anchor="${anchor}">${escapeXml(content)}</text>`;
}
