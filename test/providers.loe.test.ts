import { describe, expect, it } from "vitest";
import { loeProvider, parseLoeHtml } from "../src/providers/loe.ts";
import { fixture, NOV27_10AM } from "./helpers.ts";

const [todayReq, tomorrowReq] = loeProvider.requests();
const ctx = { nowMs: NOV27_10AM };
const header = "<p><b>Графік погодинних відключень на 28.11.2026</b></p>";

describe("Lvivoblenergo adapter (recorded 2026-11-27)", () => {
  it("parses the 'Today' menu item", () => {
    const { days } = loeProvider.parse(todayReq!, fixture("loe/today-2026-11-27.json"), ctx);
    expect(days).toHaveLength(1);
    const d = days[0]!;
    expect(d.day).toBe("2026-11-27");
    expect(d.status).toBe("schedule");
    expect(d.sourceUpdatedAt).toBe("22:03 26.11.2026");
    expect(Object.keys(d.groups)).toHaveLength(12);
    expect(d.groups["1.1"]).toEqual([{ start: 1260, end: 1440, kind: "definite" }]);
    expect(d.groups["4.2"]).toEqual([
      { start: 480, end: 630, kind: "definite" },
      { start: 840, end: 1050, kind: "definite" },
    ]);
  });

  it("treats an empty 'Tomorrow' item as not published yet", () => {
    expect(loeProvider.parse(tomorrowReq!, fixture("loe/tomorrow-empty-2026-11-27.json"), ctx).days).toEqual([]);
  });

  it("understands groups that have power all day", () => {
    const d = parseLoeHtml(`${header}<p>Група 1.1. Електроенергія є.</p><p>Група 1.2. Електроенергії немає з 10:00 до 12:00.</p>`);
    expect(d.groups).toEqual({ "1.1": [], "1.2": [{ start: 600, end: 720, kind: "definite" }] });
  });

  it("reports 'no outages' when every group has power", () => {
    expect(parseLoeHtml(`${header}<p>Група 1.1. Електроенергія є.</p>`).status).toBe("no_outages");
  });

  it.each([
    ["missing header", "<p>Група 1.1. Електроенергії немає з 10:00 до 12:00.</p>", /header not found/],
    ["reworded group line", `${header}<p>Група 1.1. Відключення 10:00-12:00.</p>`, /cannot understand/],
    ["no groups", `${header}<p>Скоро буде</p>`, /no group lines/],
    ["inverted range", `${header}<p>Група 1.1. Електроенергії немає з 12:00 до 10:00.</p>`, /inverted/],
  ])("fails loudly on layout change: %s", (_n, html, error) => {
    expect(() => parseLoeHtml(html)).toThrow(error);
  });

  it("rejects a non-JSON API response", () => {
    expect(() => loeProvider.parse(todayReq!, "<html>error</html>", ctx)).toThrow(/not JSON/);
  });
});
