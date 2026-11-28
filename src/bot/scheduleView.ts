import { createHash } from "node:crypto";
import type { Lang, Repo, Subscription } from "../db/repo.ts";
import type { HealthMonitor } from "../health/monitor.ts";
import { findRegion, providerOf } from "../providers/registry.ts";
import { svgToPng } from "../render/png.ts";
import { renderScheduleSvg } from "../render/svg.ts";
import { renderScheduleText } from "../render/text.ts";
import { addDays, dayKeyOf, minuteOfDay, type DayKey } from "../time/kyiv.ts";

export type Which = "today" | "tomorrow";

export interface ScheduleView {
  day: DayKey;
  caption: string;
  /** Changes whenever anything visible in the picture changes; used to reuse Telegram file_ids. */
  photoKey: string;
  renderPng: () => Buffer;
}

/** Assembles text and image for one subscription and day from the stored schedule. */
export function buildScheduleView(
  repo: Repo,
  health: HealthMonitor,
  sub: Pick<Subscription, "regionId" | "groupId" | "label">,
  which: Which,
  lang: Lang,
  nowMs: number,
  botUsername?: string,
): ScheduleView {
  const today = dayKeyOf(nowMs);
  const day = which === "today" ? today : addDays(today, 1);
  const region = findRegion(sub.regionId);
  const provider = providerOf(sub.regionId);
  const schedule = repo.getSchedule(sub.regionId).find((d) => d.day === day);
  const common = {
    lang,
    label: sub.label,
    groupId: sub.groupId,
    regionName: region?.name[lang] ?? sub.regionId,
    sourceName: provider?.name[lang] ?? "?",
    day,
    schedule,
  };
  const caption = renderScheduleText({ ...common, stale: provider ? health.isStale(provider.id) : false });
  // The "now" marker moves, so today's image is keyed per 10 minutes to keep the cache useful.
  const nowMinute = which === "today" ? minuteOfDay(nowMs) : undefined;
  const nowBucket = nowMinute === undefined ? "-" : String(Math.floor(nowMinute / 10));
  const photoKey = createHash("sha1")
    .update(JSON.stringify([common.regionName, sub.groupId, sub.label, day, lang, schedule ?? null, nowBucket, botUsername]))
    .digest("hex");
  return {
    day,
    caption,
    photoKey,
    renderPng: () =>
      svgToPng(
        renderScheduleSvg({
          ...common,
          nowMinute: nowMinute === undefined ? undefined : Math.floor(nowMinute / 10) * 10,
          botUsername,
        }),
      ),
  };
}
