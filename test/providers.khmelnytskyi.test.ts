import { describe, expect, it } from "vitest";
import { khmelnytskyiProvider, parseKhmelnytskyiHtml } from "../src/providers/khmelnytskyi.ts";
import { fixture, kyiv } from "./helpers.ts";

const page = fixture("khmelnytskyi/page-2026-11-28.html");
const now = kyiv("2026-11-28T00:30");
const wrap = (sections: string[]) =>
  `<main><div class="page__content container"><div class="post">${sections.join("<hr />")}</div></div></main>`;
const full = (date: string, lines: string) =>
  `<p>За розпорядженням НЕК «Укренерго» ${date} р. на Хмельниччині будуть застосовані графіки погодинних відключень (ГПВ).</p><p>Години відсутності електроенергії:</p><p>${lines}</p>`;

describe("Khmelnytskyioblenergo adapter (recorded 2026-11-28)", () => {
  it("parses the announcement feed and keeps only the latest day and the day before", () => {
    const { days, warnings } = parseKhmelnytskyiHtml(page, now);
    expect(warnings).toEqual([]);
    expect(days.map((d) => [d.day, d.status, Object.keys(d.groups).length])).toEqual([
      ["2026-11-27", "schedule", 12],
      ["2026-11-28", "schedule", 12],
    ]);
    expect(days[0]!.groups["1.1"]).toEqual([
      { start: 360, end: 480, kind: "definite" },
      { start: 660, end: 840, kind: "definite" },
      { start: 1020, end: 1200, kind: "definite" },
      { start: 1320, end: 1440, kind: "definite" },
    ]);
  });

  it("adds 'Додаткові години' on top of the day's schedule (written '28 листопада', no year)", () => {
    const d28 = parseKhmelnytskyiHtml(page, now).days[1]!;
    // 1.1 and 5.1 got an extra 00:00-01:00; 1.2 did not.
    expect(d28.groups["1.1"]).toEqual([
      { start: 0, end: 60, kind: "definite" },
      { start: 720, end: 960, kind: "definite" },
      { start: 1140, end: 1320, kind: "definite" },
    ]);
    expect(d28.groups["5.1"]![0]).toEqual({ start: 0, end: 60, kind: "definite" });
    expect(d28.groups["1.2"]![0]).toEqual({ start: 480, end: 720, kind: "definite" });
    expect(d28.sourceUpdatedAt).toBe("23:50");
  });

  it("lets a revision replace the day it revises", () => {
    const html = wrap([
      "<p>оновлено графік погодинних відключень (ГПВ) на 28.11.2026 р. (оновлено 23:40)</p><p>Підчерга 1.1 – 10:00-12:00.</p>",
      full("28.11.2026", "Підчерга 1.1 – 06:00-08:00; 12:00-16:00."),
    ]);
    expect(parseKhmelnytskyiHtml(html, now).days[0]!.groups).toEqual({ "1.1": [{ start: 600, end: 720, kind: "definite" }] });
  });

  it("understands a cancellation", () => {
    const html = wrap(["<p>ГПВ на 29.11.2026 р. на Хмельниччині не застосовуватимуться.</p>", full("28.11.2026", "Підчерга 1.1 – 06:00-08:00.")]);
    const { days } = parseKhmelnytskyiHtml(html, now);
    expect(days.map((d) => [d.day, d.status])).toEqual([
      ["2026-11-28", "schedule"],
      ["2026-11-29", "no_outages"],
    ]);
  });

  it("reports additions that have no base schedule", () => {
    const html = wrap(["<p>оновлено графік погодинних відключень (ГПВ) на 28 листопада</p><p>Додаткові години:</p><p>Підчерга 1.1 - 00:00-01:00</p>"]);
    expect(parseKhmelnytskyiHtml(html, now).warnings[0]).toMatch(/without a base schedule/);
  });

  it("fails loudly on layout changes", () => {
    expect(() => parseKhmelnytskyiHtml("<html><body>Технічні роботи</body></html>", now)).toThrow(/\.post not found/);
    expect(() => parseKhmelnytskyiHtml(wrap(["<p>Новини компанії</p>"]), now)).toThrow(/no schedule announcements/);
    expect(() => parseKhmelnytskyiHtml(wrap([full("28.11.2026", "Підчерга 1.1 – з дванадцятої до шістнадцятої")]), now)).toThrow(
      /cannot understand/,
    );
    expect(() => parseKhmelnytskyiHtml(wrap([full("28.11.2026", "Підчерга 1.1 – 16:00-12:00")]), now)).toThrow(/inverted/);
  });

  it("polls one page", () => {
    expect(khmelnytskyiProvider.requests().map((r) => r.url)).toEqual(["https://hoe.com.ua/page/pogodinni-vidkljuchennja"]);
  });
});
