import * as cheerio from "cheerio";
import { z } from "zod";
import type { DaySchedule, Interval } from "../domain/model.ts";
import { normalizeIntervals } from "../domain/normalize.ts";
import { addDays, dayKeyOf, minuteOfDay, parseKyivLocal, parseUkrainianDate, type DayKey } from "../time/kyiv.ts";
import { parseTimeRanges, squash } from "./textRanges.ts";
import { ParseError, type ParsedDays, type ParsedPart, type ProviderAdapter, type SourceRequest } from "./types.ts";

/**
 * Cherkasyoblenergo announces the hourly schedule as news posts on its website,
 * which is backed by a public JSON API:
 *
 *   GET /api/v1/posts/category/news?lang=uk&page=0&size=20   -> latest posts
 *   GET /api/v1/posts/{slug}?lang=uk                          -> one post, HTML content
 *
 * Every day gets "Графік погодинних відключень (ГПВ) на 28 листопада", often
 * followed by "Оновлено графік ... на 28 листопада" posts. An update published
 * during that day lists outages from its publish time on, so earlier hours are
 * kept from the previous version. One schedule covers the whole oblast,
 * including Smila. Lines look like "1.1 06:00 - 08:00, 13:00 - 15:00".
 */
const SITE = "https://www.cherkasyoblenergo.com";
export const CHERKASY_LIST_URL = `${SITE}/api/v1/posts/category/news?lang=uk&page=0&size=20`;

const listSchema = z.object({
  success: z.literal(true),
  data: z.looseObject({
    content: z.array(z.looseObject({ id: z.number(), title: z.string(), slug: z.string(), publishedAt: z.string() })),
  }),
});
const postSchema = z.object({
  success: z.literal(true),
  data: z.looseObject({ id: z.number(), title: z.string(), content: z.string(), publishedAt: z.string() }),
});

const IS_GPV = /погодинних\s+відключень|ГПВ/iu;
const IS_BUSINESS = /ГОП|обмеження\s+потужності/iu;
const IS_UPDATE = /оновлен/iu;
const NOT_APPLIED = /не\s+(?:будуть\s+)?застосов|не\s+застосовуватим|скасован/iu;
const GROUP_LINE = /^(\d{1,2}\.\d{1,2})\.?\s*[-–—:]?\s*(.*)$/u;

export const cherkasyProvider: ProviderAdapter = {
  id: "cherkasy",
  name: { uk: "Черкасиобленерго", en: "Cherkasyoblenergo" },
  sourcePage: `${SITE}/media?category=news`,
  regions: [
    {
      id: "cherkasy",
      providerId: "cherkasy",
      name: { uk: "Черкащина, зокрема Сміла (Черкасиобленерго)", en: "Cherkasy region incl. Smila (Cherkasyoblenergo)" },
      defaultGroups: ["1.1", "1.2", "2.1", "2.2", "3.1", "3.2", "4.1", "4.2", "5.1", "5.2", "6.1", "6.2"],
    },
  ],
  minPollMinutes: 10,

  requests(): SourceRequest[] {
    return [{ key: "list", regionId: "cherkasy", url: CHERKASY_LIST_URL, accept: "application/json" }];
  },

  followUps(request, body): SourceRequest[] {
    if (request.key !== "list") return [];
    return selectSchedulePosts(body).map((p) => ({
      key: `post:${p.id}`,
      regionId: "cherkasy",
      url: `${SITE}/api/v1/posts/${encodeURIComponent(p.slug)}?lang=uk`,
      accept: "application/json",
      meta: { publishedAt: p.publishedAt, day: p.day, update: p.update ? "1" : "" },
    }));
  },

  parse(request, body): ParsedDays {
    if (request.key === "list") {
      parseList(body); // validates the shape; the list itself carries no schedule
      return { days: [], warnings: [] };
    }
    return { days: [parseCherkasyPost(body, request.meta?.day)], warnings: [] };
  },

  combine(parts): DaySchedule[] {
    return combineCherkasy(parts);
  },
};

interface ListedPost {
  id: number;
  slug: string;
  publishedAt: string;
  day: DayKey;
  update: boolean;
}

function parseList(body: string) {
  let json: unknown;
  try {
    json = JSON.parse(body);
  } catch {
    throw new ParseError("Cherkasy: news list is not JSON");
  }
  const parsed = listSchema.safeParse(json);
  if (!parsed.success) throw new ParseError(`Cherkasy: unexpected news list shape: ${parsed.error.issues[0]?.message ?? "?"}`);
  return parsed.data.data.content;
}

/**
 * Picks the schedule posts worth fetching: those for the latest announced day
 * and the day before it, oldest first, so later posts override earlier ones.
 */
export function selectSchedulePosts(body: string): ListedPost[] {
  const posts: ListedPost[] = [];
  for (const p of parseList(body)) {
    if (!IS_GPV.test(p.title) || IS_BUSINESS.test(p.title)) continue;
    const published = parseKyivLocal(p.publishedAt);
    const day = parseUkrainianDate(p.title, published);
    if (!day) continue;
    posts.push({ id: p.id, slug: p.slug, publishedAt: p.publishedAt, day, update: IS_UPDATE.test(p.title) });
  }
  const latest = posts.map((p) => p.day).sort().at(-1);
  if (!latest) return [];
  return posts
    .filter((p) => p.day >= addDays(latest, -1))
    .sort((a, b) => a.publishedAt.localeCompare(b.publishedAt));
}

export function parseCherkasyPost(body: string, dayHint?: string): DaySchedule {
  let json: unknown;
  try {
    json = JSON.parse(body);
  } catch {
    throw new ParseError("Cherkasy: post is not JSON");
  }
  const parsed = postSchema.safeParse(json);
  if (!parsed.success) throw new ParseError(`Cherkasy: unexpected post shape: ${parsed.error.issues[0]?.message ?? "?"}`);
  const post = parsed.data.data;
  const day = parseUkrainianDate(post.title, parseKyivLocal(post.publishedAt)) ?? dayHint;
  if (!day) throw new ParseError(`Cherkasy: no date in post title "${post.title}"`);

  const $ = cheerio.load(post.content);
  $("br").replaceWith("\n");
  const lines = $("p, li")
    .toArray()
    .flatMap((el) => $(el).text().split("\n"))
    .map(squash)
    .filter(Boolean);

  const groups: Record<string, Interval[]> = {};
  for (const line of lines) {
    const m = GROUP_LINE.exec(line);
    if (!m) continue;
    const groupId = m[1] ?? "";
    const ranges = parseTimeRanges(m[2] ?? "", `Cherkasy ${day} ${groupId}`);
    if (ranges.length === 0) {
      if (/відсутн|немає|без\s+відключень/iu.test(m[2] ?? "")) groups[groupId] = [];
      else throw new ParseError(`Cherkasy: cannot understand line "${line}"`);
      continue;
    }
    groups[groupId] = normalizeIntervals([...(groups[groupId] ?? []), ...ranges]);
  }

  if (Object.keys(groups).length === 0) {
    if (NOT_APPLIED.test(squash($.text()))) return { day, status: "no_outages", groups: {}, sourceUpdatedAt: post.publishedAt };
    throw new ParseError(`Cherkasy: no queue lines in "${post.title}"`);
  }
  return { day, status: "schedule", groups, sourceUpdatedAt: post.publishedAt };
}

/**
 * Applies posts in publish order. A same-day update replaces the schedule from
 * its publish time on and keeps what the previous version said about the hours
 * before it (the update no longer lists them).
 */
export function combineCherkasy(parts: readonly ParsedPart[]): DaySchedule[] {
  const byDay = new Map<DayKey, DaySchedule>();
  for (const part of parts) {
    for (const next of part.days) {
      const prev = byDay.get(next.day);
      const publishedAt = part.request.meta?.publishedAt;
      if (!prev || !publishedAt || prev.status !== "schedule" || next.status !== "schedule") {
        byDay.set(next.day, next);
        continue;
      }
      const publishedMs = parseKyivLocal(publishedAt);
      const cutoff = dayKeyOf(publishedMs) === next.day ? minuteOfDay(publishedMs) : 0;
      const groups: Record<string, Interval[]> = {};
      for (const g of new Set([...Object.keys(prev.groups), ...Object.keys(next.groups)])) {
        const before = (prev.groups[g] ?? [])
          .filter((iv) => iv.start < cutoff)
          .map((iv) => ({ ...iv, end: Math.min(iv.end, cutoff) }));
        groups[g] = normalizeIntervals([...before, ...(next.groups[g] ?? [])]);
      }
      byDay.set(next.day, { ...next, groups });
    }
  }
  return [...byDay.values()].sort((a, b) => a.day.localeCompare(b.day));
}
