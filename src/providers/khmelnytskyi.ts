import * as cheerio from "cheerio";
import type { DaySchedule, Interval } from "../domain/model.ts";
import { normalizeIntervals } from "../domain/normalize.ts";
import { addDays, parseUkrainianDate, type DayKey } from "../time/kyiv.ts";
import { parseTimeRanges, squash } from "./textRanges.ts";
import { ParseError, type ParsedDays, type ProviderAdapter, type SourceRequest } from "./types.ts";

/**
 * Khmelnytskyioblenergo publishes the hourly schedule as text on its public
 * "Погодинні відключення" page: a feed of announcements separated by <hr>,
 * newest first. Three kinds of announcement occur:
 *
 *   - full schedule:  "... 28.11.2026 р. на Хмельниччині будуть застосовані ГПВ"
 *                     followed by "Підчерга 1.1 – 12:00-16:00; 19:00-22:00."
 *   - revision:       "оновлено графік ... на 26.11.2026 р. (оновлено 23:40)" with
 *                     the full list again; it replaces the day.
 *   - additions:      "оновлено графік ... на 28 листопада ... Додаткові години
 *                     відсутності електроенергії: Підчерга 1.1 - 00:00-01:00";
 *                     these hours are added to that day's schedule.
 *
 * Announcements are applied oldest first. The page sends no ETag; it is ~50 KB.
 */
export const KHMELNYTSKYI_URL = "https://hoe.com.ua/page/pogodinni-vidkljuchennja";

const SUBQUEUE_LINE = /Підчерга\s+(\d{1,2}\.\d{1,2})\.?\s*[-–—:]\s*(.+)$/u;
const NOT_APPLIED = /не\s+(?:будуть\s+)?застосов|не\s+застосовуватим|скасован/iu;

export const khmelnytskyiProvider: ProviderAdapter = {
  id: "khmelnytskyi",
  name: { uk: "Хмельницькобленерго", en: "Khmelnytskyioblenergo" },
  sourcePage: KHMELNYTSKYI_URL,
  regions: [
    {
      id: "khmelnytskyi",
      providerId: "khmelnytskyi",
      name: { uk: "Хмельниччина (Хмельницькобленерго)", en: "Khmelnytskyi region (Khmelnytskyioblenergo)" },
      defaultGroups: ["1.1", "1.2", "2.1", "2.2", "3.1", "3.2", "4.1", "4.2", "5.1", "5.2", "6.1", "6.2"],
    },
  ],
  minPollMinutes: 10,

  requests(): SourceRequest[] {
    return [{ key: "page", regionId: "khmelnytskyi", url: KHMELNYTSKYI_URL, accept: "text/html" }];
  },

  parse(_request, body, ctx): ParsedDays {
    return parseKhmelnytskyiHtml(body, ctx.nowMs);
  },
};

interface Announcement {
  day: DayKey;
  additive: boolean;
  notApplied: boolean;
  groups: Record<string, Interval[]>;
  /** "оновлено 23:50" from the header, if given. */
  asOf: string | undefined;
}

export function parseKhmelnytskyiHtml(html: string, nowMs: number): ParsedDays {
  const $ = cheerio.load(html);
  const post = $(".page__content .post").first();
  if (post.length === 0) throw new ParseError("Khmelnytskyi: content block .post not found");

  // Split the feed at <hr> into announcements; keep <br> as line breaks.
  post.find("br").replaceWith("\n");
  const sections: string[][] = [[]];
  post.children().each((_, el) => {
    if ($(el).is("hr")) {
      sections.push([]);
      return;
    }
    const lines = $(el)
      .text()
      .split("\n")
      .map(squash)
      .filter(Boolean);
    sections.at(-1)?.push(...lines);
  });

  // Dates without a year ("28 листопада") are resolved against fully dated announcements.
  const fullDates = sections.flat().flatMap((l) => {
    const m = /(\d{2})\.(\d{2})\.(\d{4})/.exec(l);
    return m ? [`${m[3]}-${m[2]}-${m[1]}`] : [];
  });
  const reference = fullDates.length > 0 ? Date.parse(`${fullDates.sort().at(-1)}T12:00:00Z`) : nowMs;

  const announcements: Announcement[] = [];
  for (const lines of sections) {
    const header = lines.find((l) => /ГПВ|погодинних відключень/iu.test(l));
    if (!header) continue;
    const day = parseUkrainianDate(header, reference);
    if (!day) continue;
    const groups: Record<string, Interval[]> = {};
    for (const line of lines) {
      const m = SUBQUEUE_LINE.exec(line);
      if (!m) continue;
      const groupId = m[1] ?? "";
      const ranges = parseTimeRanges(m[2] ?? "", `Khmelnytskyi ${day} ${groupId}`);
      if (ranges.length === 0) throw new ParseError(`Khmelnytskyi: cannot understand line "${line}"`);
      groups[groupId] = [...(groups[groupId] ?? []), ...ranges];
    }
    const text = lines.join(" ");
    const notApplied = NOT_APPLIED.test(text) && Object.keys(groups).length === 0;
    if (Object.keys(groups).length === 0 && !notApplied) continue; // unrelated announcement
    const asOf = /оновлено,?\s*(\d{1,2}:\d{2})/iu.exec(header)?.[1];
    announcements.push({ day, additive: /Додаткові години/iu.test(text), notApplied, groups, asOf });
  }
  if (announcements.length === 0) throw new ParseError("Khmelnytskyi: no schedule announcements found");

  // Apply oldest first (the page lists newest first).
  const byDay = new Map<DayKey, DaySchedule>();
  const warnings: string[] = [];
  for (const a of announcements.reverse()) {
    const existing = byDay.get(a.day);
    if (a.notApplied) {
      byDay.set(a.day, { day: a.day, status: "no_outages", groups: {}, sourceUpdatedAt: a.asOf });
    } else if (a.additive) {
      if (!existing) warnings.push(`Khmelnytskyi: additional hours for ${a.day} without a base schedule`);
      const groups = { ...(existing?.groups ?? {}) };
      for (const [g, ivs] of Object.entries(a.groups)) groups[g] = [...(groups[g] ?? []), ...ivs];
      byDay.set(a.day, { day: a.day, status: "schedule", groups, sourceUpdatedAt: a.asOf ?? existing?.sourceUpdatedAt });
    } else {
      byDay.set(a.day, { day: a.day, status: "schedule", groups: { ...a.groups }, sourceUpdatedAt: a.asOf });
    }
  }

  // The feed keeps history; only the latest day and the one before it matter.
  const latest = [...byDay.keys()].sort().at(-1) ?? "";
  const days = [...byDay.values()]
    .filter((d) => d.day >= addDays(latest, -1))
    .sort((a, b) => a.day.localeCompare(b.day))
    .map((d) => ({
      ...d,
      groups: Object.fromEntries(Object.entries(d.groups).map(([g, ivs]) => [g, normalizeIntervals(ivs)])),
    }));
  return { days, warnings };
}
