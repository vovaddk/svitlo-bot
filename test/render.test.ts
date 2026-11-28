import { describe, expect, it } from "vitest";
import type { DaySchedule } from "../src/domain/model.ts";
import { changeMessage, eventMessage } from "../src/notify/messages.ts";
import { svgToPng } from "../src/render/png.ts";
import { renderScheduleSvg } from "../src/render/svg.ts";
import { formatSourceTime, renderScheduleText } from "../src/render/text.ts";
import { buildBlocks } from "../src/scheduler/planner.ts";
import { kyiv } from "./helpers.ts";

const schedule: DaySchedule = {
  day: "2026-11-27",
  status: "schedule",
  groups: {
    "1": [
      { start: 690, end: 870, kind: "definite" },
      { start: 870, end: 900, kind: "possible" },
    ],
  },
  sourceUpdatedAt: "2026-11-26T22:45:01+00:00",
};
const input = {
  lang: "uk" as const,
  label: "Дім <script>",
  groupId: "1",
  regionName: "Чернівеччина",
  sourceName: "Чернівціобленерго",
  day: "2026-11-27",
  schedule,
};

describe("text rendering", () => {
  it("renders a day with definite and possible outages, escaping user labels", () => {
    const text = renderScheduleText(input);
    expect(text).toContain("<b>Дім &lt;script&gt;</b> · Черга 1");
    expect(text).toContain("Пʼятниця, 27 листопада");
    expect(text).toContain("🔴 11:30–14:30");
    expect(text).toContain("🟡 14:30–15:00 (можливо)");
    expect(text).toContain("Без світла: 3 год");
    expect(text).toContain("Оновлено: 00:45 27.11"); // 22:45Z is 00:45 in Kyiv
  });

  it("reads offset-less source timestamps as Kyiv time even on a UTC server", () => {
    // vitest runs with TZ=UTC
    expect(formatSourceTime("2026-11-27T20:42:00")).toBe("20:42 27.11");
    expect(formatSourceTime("2026-11-26T22:45:01+00:00")).toBe("00:45 27.11");
    expect(formatSourceTime("22:03 26.11.2026")).toBe("22:03 26.11.2026");
  });

  it("renders waiting / no data / English", () => {
    expect(renderScheduleText({ ...input, schedule: { day: "2026-11-28", status: "waiting", groups: {} } })).toContain("ще не опубліковано");
    expect(renderScheduleText({ ...input, schedule: undefined })).toContain("Немає даних");
    expect(renderScheduleText({ ...input, lang: "en" })).toContain("Friday, 27 November");
  });

  it("builds reminder and change messages", () => {
    const [block] = buildBlocks([schedule], "1");
    const msg = eventMessage({ type: "off", subId: 1, regionId: "cherkasy", groupId: "1", label: "Дім", leadMin: 15, block: block! }, "uk", kyiv("2026-11-27T11:15"));
    expect(msg).toContain("Через 15 хв відключення");
    expect(msg).toContain("11:30–15:00");
    expect(msg).toContain("частина можлива: 14:30–15:00");
    const on = eventMessage({ type: "on", subId: 1, regionId: "cherkasy", groupId: "1", label: "Дім", leadMin: 10, block: block! }, "en", kyiv("2026-11-27T14:50"));
    expect(on).toContain("Power should be back in about 10 min (at 15:00)");

    const change = changeMessage(
      {
        subId: 1,
        regionId: "lviv",
        groupId: "1.1",
        label: "Дім",
        day: "2026-11-28",
        change: "changed",
        before: { status: "schedule", intervals: [{ start: 600, end: 720, kind: "definite" }] },
        after: { status: "no_outages", intervals: [] },
      },
      "uk",
    );
    expect(change).toContain("Графік на сб, 28.11 змінився");
    expect(change).toContain("Відключень не заплановано");
    expect(change).toContain("10:00–12:00");
  });
});

describe("image rendering", () => {
  it("draws outages on a 24-hour timeline", () => {
    const svg = renderScheduleSvg({ ...input, nowMinute: 600 });
    expect(svg).toMatch(/^<svg /);
    expect(svg).toContain("Дім &lt;script&gt;"); // escaped
    expect(svg).toContain('fill="#dc2626"'); // definite outage block
    expect(svg).toContain('fill="url(#hatch)"'); // possible outage block
    expect(svg).toContain("11:30–14:30");
  });

  it("converts SVG to a PNG with the bundled font", () => {
    const png = svgToPng(renderScheduleSvg(input));
    expect(png.subarray(0, 8)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    expect(png.readUInt32BE(16)).toBe(1080); // width from the IHDR chunk
    expect(png.length).toBeGreaterThan(10_000);
  });
});
