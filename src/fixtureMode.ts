import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { DaySchedule } from "./domain/model.ts";
import type { FetchOutcome } from "./fetch/politeFetcher.ts";
import type { Fetcher } from "./poller.ts";
import { addDays, dayKeyOf, daysBetween } from "./time/kyiv.ts";

/** Recorded real responses used by tests and by `npm run start:fixtures`. */
export const FIXTURE_DIR = join(import.meta.dirname, "..", "test", "fixtures");

/** The day each region's fixtures were recorded ("today" at recording time). */
export const FIXTURE_DAYS: Record<string, string> = {
  kyiv: "2026-11-27",
  lviv: "2026-11-27",
  khmelnytskyi: "2026-11-28",
  cherkasy: "2026-11-28",
};

const CHERKASY_POST = "https://www.cherkasyoblenergo.com/api/v1/posts/";

export const FIXTURE_FILES: Record<string, string> = {
  "https://app.yasno.ua/api/blackout-service/public/shutdowns/regions/25/dsos/902/planned-outages": "yasno/kyiv-902-2026-11-27.json",
  "https://api.loe.lviv.ua/api/menu_items/238": "loe/today-2026-11-27.json",
  "https://api.loe.lviv.ua/api/menu_items/256": "loe/tomorrow-empty-2026-11-27.json",
  "https://hoe.com.ua/page/pogodinni-vidkljuchennja": "khmelnytskyi/page-2026-11-28.html",
  "https://www.cherkasyoblenergo.com/api/v1/posts/category/news?lang=uk&page=0&size=20": "cherkasy/list-2026-11-28.json",
  [`${CHERKASY_POST}hrafik-pohodynnykh-vidklyuchen-hpv-na-27-lystopada?lang=uk`]: "cherkasy/post-hpv-27-lystopada.json",
  [`${CHERKASY_POST}onovleno-hrafik-pohodynnykh-vidklyuchen-hpv-na-27-lystopada?lang=uk`]: "cherkasy/post-onovleno-hpv-27-lystopada.json",
  [`${CHERKASY_POST}hrafik-pohodynnykh-vidklyuchen-hpv-na-28-lystopada?lang=uk`]: "cherkasy/post-hpv-28-lystopada.json",
};

/** Serves fixture files instead of hitting the network: "fresh" once, then "not-modified". */
export class FixtureFetcher implements Fetcher {
  private readonly served = new Set<string>();

  fetch(url: string): Promise<FetchOutcome> {
    const file = FIXTURE_FILES[url];
    if (!file) return Promise.reject(new Error(`No fixture for ${url}`));
    const body = readFileSync(join(FIXTURE_DIR, file), "utf8");
    const kind = this.served.has(url) ? "not-modified" : "fresh";
    this.served.add(url);
    return Promise.resolve({ kind, body });
  }
}

/** Moves recorded dates so that the recording day becomes "today"; keeps the demo useful on any date. */
export function rebaseFixtureDays(days: DaySchedule[], nowMs: number, regionId: string): DaySchedule[] {
  const recorded = FIXTURE_DAYS[regionId];
  if (!recorded) return days;
  const shift = daysBetween(recorded, dayKeyOf(nowMs));
  if (shift === 0) return days;
  return days.map((d) => ({ ...d, day: addDays(d.day, shift) }));
}
