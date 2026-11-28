import * as cheerio from "cheerio";
import { z } from "zod";
import type { DaySchedule, Interval } from "../domain/model.ts";
import { normalizeIntervals } from "../domain/normalize.ts";
import { parseDottedDate, parseHhMm } from "../time/kyiv.ts";
import { ParseError, type ParsedDays, type ProviderAdapter, type SourceRequest } from "./types.ts";

/**
 * Lvivoblenergo (LOE) publishes the hourly schedule through the public JSON-LD
 * API behind its website (poweron.loe.lviv.ua). The "Today" and "Tomorrow"
 * menu items carry the schedule as a short HTML fragment:
 *
 *   <p><b>Графік погодинних відключень на 27.11.2026</b></p>
 *   <p><b>Інформація станом на 22:03 26.11.2026</b></p>
 *   <p>Група 1.1. Електроенергії немає з 21:00 до 24:00.</p>
 *
 * We request the two small menu items instead of the 2 MB menu listing (which
 * embeds the whole image archive). Both send an ETag and honour If-None-Match.
 */
const API = "https://api.loe.lviv.ua/api/menu_items";
const ITEMS = [
  { key: "today", id: 238 },
  { key: "tomorrow", id: 256 },
];

const itemSchema = z.looseObject({
  id: z.number(),
  name: z.string(),
  rawHtml: z.string().nullish(),
});

export const loeProvider: ProviderAdapter = {
  id: "loe",
  name: { uk: "Львівобленерго", en: "Lvivoblenergo" },
  sourcePage: "https://poweron.loe.lviv.ua/",
  regions: [
    {
      id: "lviv",
      providerId: "loe",
      name: { uk: "Львівщина (Львівобленерго)", en: "Lviv region (Lvivoblenergo)" },
      defaultGroups: ["1.1", "1.2", "2.1", "2.2", "3.1", "3.2", "4.1", "4.2", "5.1", "5.2", "6.1", "6.2"],
    },
  ],
  minPollMinutes: 5,

  requests(): SourceRequest[] {
    return ITEMS.map((i) => ({
      key: i.key,
      regionId: "lviv",
      url: `${API}/${i.id}`,
      accept: "application/ld+json, application/json",
    }));
  },

  parse(_request, body): ParsedDays {
    let json: unknown;
    try {
      json = JSON.parse(body);
    } catch {
      throw new ParseError("LOE: response is not JSON");
    }
    const item = itemSchema.safeParse(json);
    if (!item.success) throw new ParseError("LOE: unexpected menu item shape");
    const html = item.data.rawHtml?.trim() ?? "";
    // An empty item simply means that day's schedule is not published yet.
    if (!html) return { days: [], warnings: [] };
    return { days: [parseLoeHtml(html)], warnings: [] };
  },
};

const GROUP_LINE = /^Група\s+(\d{1,2}\.\d{1,2})\.?\s*(.*)$/u;
const RANGE = /з\s+(\d{1,2}:\d{2})\s+до\s+(\d{1,2}:\d{2})/gu;

export function parseLoeHtml(html: string): DaySchedule {
  const $ = cheerio.load(html);
  const lines = $("p")
    .toArray()
    .map((p) => $(p).text().replace(/\s+/g, " ").trim())
    .filter(Boolean);

  const header = lines.find((l) => /Графік погодинних відключень на/u.test(l));
  if (!header) throw new ParseError("LOE: schedule header not found");
  const day = parseDottedDate(header);

  const asOfLine = lines.find((l) => /станом на/u.test(l));
  const asOf = asOfLine ? /станом на\s+(\d{1,2}:\d{2}\s+\d{2}\.\d{2}\.\d{4})/u.exec(asOfLine)?.[1] : undefined;

  const groups: Record<string, Interval[]> = {};
  for (const line of lines) {
    const m = GROUP_LINE.exec(line);
    if (!m) continue;
    const groupId = m[1] ?? "";
    const rest = m[2] ?? "";
    const intervals: Interval[] = [];
    for (const r of rest.matchAll(RANGE)) {
      const start = parseHhMm(r[1] ?? "");
      const end = parseHhMm(r[2] ?? "");
      if (end <= start) throw new ParseError(`LOE: group ${groupId} has inverted range ${r[0]}`);
      intervals.push({ start, end, kind: "definite" });
    }
    if (intervals.length === 0 && !/Електроенергія\s+є/iu.test(rest)) {
      throw new ParseError(`LOE: cannot understand line "${line}"`);
    }
    groups[groupId] = normalizeIntervals(intervals);
  }
  if (Object.keys(groups).length === 0) throw new ParseError("LOE: no group lines found");

  const anyOutage = Object.values(groups).some((g) => g.length > 0);
  return { day, status: anyOutage ? "schedule" : "no_outages", groups, sourceUpdatedAt: asOf };
}
