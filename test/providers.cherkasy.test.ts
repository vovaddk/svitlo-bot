import { describe, expect, it } from "vitest";
import {
  CHERKASY_LIST_URL,
  cherkasyProvider,
  combineCherkasy,
  parseCherkasyPost,
  selectSchedulePosts,
} from "../src/providers/cherkasy.ts";
import type { SourceRequest } from "../src/providers/types.ts";
import { parseUkrainianDate } from "../src/time/kyiv.ts";
import { fixture, kyiv } from "./helpers.ts";

const list = fixture("cherkasy/list-2026-11-28.json");
const post = (title: string, content: string, publishedAt = "2026-11-27T20:42:00") =>
  JSON.stringify({ success: true, data: { id: 1, title, content, publishedAt } });
const req = (publishedAt: string): SourceRequest => ({ key: publishedAt, regionId: "cherkasy", url: "x", accept: "x", meta: { publishedAt } });

describe("Cherkasyoblenergo adapter (recorded 2026-11-28)", () => {
  it("selects schedule posts for the latest day and the day before, oldest first, skipping business limits", () => {
    expect(selectSchedulePosts(list).map((p) => [p.id, p.day, p.update])).toEqual([
      [5010, "2026-11-27", false],
      [5011, "2026-11-27", true],
      [5013, "2026-11-28", false],
    ]);
    const followUps = cherkasyProvider.followUps!(cherkasyProvider.requests()[0]!, list, { nowMs: Date.now() });
    expect(followUps[0]!.url).toBe(
      "https://www.cherkasyoblenergo.com/api/v1/posts/hrafik-pohodynnykh-vidklyuchen-hpv-na-27-lystopada?lang=uk",
    );
    expect(cherkasyProvider.requests()[0]!.url).toBe(CHERKASY_LIST_URL);
  });

  it("parses a schedule post whose times are split across <span>s", () => {
    const d = parseCherkasyPost(fixture("cherkasy/post-hpv-28-lystopada.json"));
    expect(d.day).toBe("2026-11-28");
    expect(d.sourceUpdatedAt).toBe("2026-11-27T20:42:00");
    expect(Object.keys(d.groups)).toEqual(["1.1", "1.2", "2.1", "2.2", "3.1", "3.2", "4.1", "4.2", "5.1", "5.2", "6.1", "6.2"]);
    expect(d.groups["5.1"]).toEqual([
      { start: 660, end: 840, kind: "definite" },
      { start: 1020, end: 1200, kind: "definite" },
      { start: 1380, end: 1440, kind: "definite" },
    ]);
  });

  it("merges a same-day update: earlier hours from the original, the rest from the update", () => {
    const parts = [
      { request: req("2026-11-26T22:09:00"), days: [parseCherkasyPost(fixture("cherkasy/post-hpv-27-lystopada.json"))] },
      { request: req("2026-11-27T12:28:00"), days: [parseCherkasyPost(fixture("cherkasy/post-onovleno-hpv-27-lystopada.json"))] },
    ];
    const [d] = combineCherkasy(parts);
    // Original: 08-10, 14-16, 19-22. Update at 12:28: 13-16, 19-22.
    expect(d!.groups["1.1"]).toEqual([
      { start: 480, end: 600, kind: "definite" },
      { start: 780, end: 960, kind: "definite" },
      { start: 1140, end: 1320, kind: "definite" },
    ]);
    expect(d!.sourceUpdatedAt).toBe("2026-11-27T12:28:00");
  });

  it("treats an update published the evening before as a full replacement", () => {
    const base = parseCherkasyPost(post("ГПВ на 28 листопада", "<p>1.1 06:00 - 08:00</p>"));
    const update = parseCherkasyPost(post("Оновлено ГПВ на 28 листопада", "<p>1.1 10:00 - 12:00</p>", "2026-11-27T23:10:00"));
    const [d] = combineCherkasy([
      { request: req("2026-11-27T20:42:00"), days: [base] },
      { request: req("2026-11-27T23:10:00"), days: [update] },
    ]);
    expect(d!.groups["1.1"]).toEqual([{ start: 600, end: 720, kind: "definite" }]);
  });

  it("understands a cancellation post", () => {
    const d = parseCherkasyPost(post("ГПВ на 29 листопада", "<p>29 листопада графіки погодинних відключень не застосовуватимуться.</p>"));
    expect(d).toMatchObject({ day: "2026-11-29", status: "no_outages" });
  });

  it("fails loudly on layout changes", () => {
    expect(() => parseCherkasyPost("<html>")).toThrow(/not JSON/);
    expect(() => parseCherkasyPost(JSON.stringify({ success: true, data: { title: "x" } }))).toThrow(/unexpected post shape/);
    expect(() => parseCherkasyPost(post("ГПВ на 28 листопада", "<p>Черга 1.1: з восьмої до десятої</p>"))).toThrow(/no queue lines/);
    expect(() => parseCherkasyPost(post("ГПВ на 28 листопада", "<p>1.1 з восьмої до десятої</p>"))).toThrow(/cannot understand/);
    expect(() => selectSchedulePosts(JSON.stringify({ success: true, data: { items: [] } }))).toThrow(/unexpected news list shape/);
  });
});

describe("parseUkrainianDate", () => {
  it("resolves the year closest to the reference time", () => {
    expect(parseUkrainianDate("ГПВ на 28 листопада", kyiv("2026-11-27T20:00"))).toBe("2026-11-28");
    expect(parseUkrainianDate("ГПВ на 1 січня", kyiv("2026-12-31T20:00"))).toBe("2027-01-01");
    expect(parseUkrainianDate("ГПВ на 31 грудня", kyiv("2027-01-01T01:00"))).toBe("2026-12-31");
    expect(parseUkrainianDate("на 26.11.2026 р.", kyiv("2026-11-28T00:00"))).toBe("2026-11-26");
    expect(parseUkrainianDate("без дати", kyiv("2026-11-28T00:00"))).toBeNull();
  });
});
