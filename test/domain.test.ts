import { describe, expect, it } from "vitest";
import { diffSchedules } from "../src/domain/diff.ts";
import type { DaySchedule, Interval } from "../src/domain/model.ts";
import { compareGroupIds } from "../src/domain/model.ts";
import { cellsToIntervals, normalizeIntervals } from "../src/domain/normalize.ts";
import { checkPlausibility } from "../src/domain/plausibility.ts";
import { kyiv, NOV27_10AM } from "./helpers.ts";

const D = (start: number, end: number): Interval => ({ start, end, kind: "definite" });
const P = (start: number, end: number): Interval => ({ start, end, kind: "possible" });
const day = (d: string, groups: Record<string, Interval[]>, status: DaySchedule["status"] = "schedule"): DaySchedule => ({
  day: d,
  status,
  groups,
});

describe("normalizeIntervals / cellsToIntervals", () => {
  it("sorts and merges touching intervals of the same kind", () => {
    expect(normalizeIntervals([D(120, 180), D(0, 60), D(60, 120)])).toEqual([D(0, 180)]);
  });

  it("lets definite win where it overlaps possible", () => {
    expect(normalizeIntervals([P(0, 120), D(60, 180)])).toEqual([P(0, 60), D(60, 180)]);
  });

  it("rejects invalid intervals", () => {
    expect(() => normalizeIntervals([D(100, 100)])).toThrow();
    expect(() => normalizeIntervals([D(0, 1441)])).toThrow();
  });

  it("turns half-hour cells into intervals", () => {
    const cells = Array<"definite" | "possible" | null>(48).fill(null);
    cells[0] = "definite";
    cells[1] = "definite";
    cells[2] = "possible";
    cells[47] = "definite";
    expect(cellsToIntervals(cells)).toEqual([D(0, 60), P(60, 90), D(1410, 1440)]);
    expect(() => cellsToIntervals(Array(7).fill(null))).toThrow();
  });

  it("orders queue ids naturally", () => {
    expect(["10.1", "2.2", "1.2", "2.1", "1.1"].sort(compareGroupIds)).toEqual(["1.1", "1.2", "2.1", "2.2", "10.1"]);
  });
});

describe("diffSchedules", () => {
  const now = NOV27_10AM; // 10:00 Kyiv, 2026-11-27

  it("reports nothing when the schedule is unchanged", () => {
    const s = [day("2026-11-27", { "1.1": [D(600, 720)] })];
    expect(diffSchedules(s, s, now).changes).toEqual([]);
  });

  it("reports a newly published day per group", () => {
    const stored = [day("2026-11-27", { "1.1": [D(600, 720)] }), day("2026-11-28", {}, "waiting")];
    const fresh = [...stored.slice(0, 1), day("2026-11-28", { "1.1": [D(60, 120)], "1.2": [] })];
    const { changes } = diffSchedules(stored, fresh, now);
    expect(changes).toEqual([
      { day: "2026-11-28", groupId: "1.1", type: "published", before: null, after: { status: "schedule", intervals: [D(60, 120)] } },
      { day: "2026-11-28", groupId: "1.2", type: "published", before: null, after: { status: "schedule", intervals: [] } },
    ]);
  });

  it("reports a revised interval with before/after", () => {
    const stored = [day("2026-11-27", { "1.1": [D(840, 960)], "1.2": [D(600, 660)] })];
    const fresh = [day("2026-11-27", { "1.1": [D(870, 960)], "1.2": [D(600, 660)] })];
    const { changes } = diffSchedules(stored, fresh, now);
    expect(changes).toHaveLength(1);
    expect(changes[0]).toMatchObject({ groupId: "1.1", type: "changed", before: { intervals: [D(840, 960)] } });
  });

  it("ignores edits to time that has already passed today", () => {
    // 10:00 now: the 06:00-08:00 interval is history; the source fixing it to 06:00-08:30 is noise.
    const stored = [day("2026-11-27", { "1.1": [D(360, 480), D(840, 960)] })];
    const fresh = [day("2026-11-27", { "1.1": [D(360, 510), D(840, 960)] })];
    expect(diffSchedules(stored, fresh, now).changes).toEqual([]);
  });

  it("does report an edit to the interval in progress", () => {
    const stored = [day("2026-11-27", { "1.1": [D(540, 660)] })];
    const fresh = [day("2026-11-27", { "1.1": [D(540, 720)] })];
    expect(diffSchedules(stored, fresh, now).changes).toHaveLength(1);
  });

  it("treats 'no outages' and 'no intervals for this group' as the same thing", () => {
    const stored = [day("2026-11-28", { "1.1": [] })];
    const fresh = [day("2026-11-28", {}, "no_outages")];
    expect(diffSchedules(stored, fresh, now).changes).toEqual([]);
  });

  it("reports cancellation of outages and switch to emergency mode", () => {
    const stored = [day("2026-11-28", { "1.1": [D(60, 120)] })];
    expect(diffSchedules(stored, [day("2026-11-28", {}, "no_outages")], now).changes[0]).toMatchObject({
      type: "changed",
      after: { status: "no_outages", intervals: [] },
    });
    expect(diffSchedules(stored, [day("2026-11-28", { "1.1": [D(60, 120)] }, "emergency")], now).changes[0]).toMatchObject({
      after: { status: "emergency" },
    });
  });

  it("never lets 'waiting' or a missing day erase what we know, and drops past days", () => {
    const stored = [day("2026-11-26", { "1.1": [D(0, 60)] }), day("2026-11-27", { "1.1": [D(600, 720)] })];
    // A one-day page switching over to tomorrow, plus a source flipping today back to waiting.
    const fresh = [day("2026-11-27", {}, "waiting"), day("2026-11-28", { "1.1": [D(60, 120)] })];
    const { merged, changes } = diffSchedules(stored, fresh, now);
    expect(merged.map((d) => [d.day, d.status])).toEqual([
      ["2026-11-27", "schedule"],
      ["2026-11-28", "schedule"],
    ]);
    expect(changes.map((c) => c.day)).toEqual(["2026-11-28"]);
  });

  it("does not announce today's schedule when all of its outages are already over", () => {
    const fresh = [day("2026-11-27", { "1.1": [D(360, 480)], "1.2": [D(360, 480), D(900, 960)] })];
    expect(diffSchedules([], fresh, now).changes.map((c) => c.groupId)).toEqual(["1.2"]);
  });

  it("ignores changes to days in the past", () => {
    const stored = [day("2026-11-26", { "1.1": [D(0, 60)] })];
    const fresh = [day("2026-11-26", { "1.1": [D(0, 120)] })];
    expect(diffSchedules(stored, fresh, kyiv("2026-11-27T00:10")).changes).toEqual([]);
  });
});

describe("checkPlausibility", () => {
  const now = NOV27_10AM;
  const groups12 = Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`${i + 1}`, [D(0, 60)]]));

  it("accepts a normal schedule", () => {
    expect(checkPlausibility([day("2026-11-27", groups12)], [], now)).toEqual({ errors: [], warnings: [] });
  });

  it("rejects empty results, far-away dates and duplicate days", () => {
    expect(checkPlausibility([], [], now).errors).toContain("no days parsed");
    expect(checkPlausibility([day("2026-12-05", groups12)], [], now).errors[0]).toMatch(/8 days away/);
    expect(checkPlausibility([day("2026-11-27", groups12), day("2026-11-27", groups12)], [], now).errors[0]).toMatch(/duplicate/);
  });

  it("rejects a sharp drop in the number of groups (typical of a layout change)", () => {
    const report = checkPlausibility([day("2026-11-27", { "1": [D(0, 60)] })], [day("2026-11-27", groups12)], now);
    expect(report.errors[0]).toMatch(/group count dropped from 12 to 1/);
  });

  it("rejects overlapping or out-of-range intervals and odd group ids", () => {
    expect(checkPlausibility([day("2026-11-27", { "1.1": [D(0, 120), D(60, 180)] })], [], now).errors[0]).toMatch(/overlapping/);
    expect(checkPlausibility([day("2026-11-27", { "1.1": [D(0, 2000)] })], [], now).errors[0]).toMatch(/Invalid interval/);
    expect(checkPlausibility([day("2026-11-27", { "Група А": [] })], [], now).errors[0]).toMatch(/odd group id/);
  });

  it("warns (but accepts) when an outage covers the whole day", () => {
    const report = checkPlausibility([day("2026-11-27", { "1.1": [D(0, 1440)] })], [], now);
    expect(report.errors).toEqual([]);
    expect(report.warnings[0]).toMatch(/whole day/);
  });
});
