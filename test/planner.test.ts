import { describe, expect, it } from "vitest";
import type { DaySchedule, Interval } from "../src/domain/model.ts";
import { formatBlockRange } from "../src/render/text.ts";
import { buildBlocks, planEvents } from "../src/scheduler/planner.ts";
import { kyiv } from "./helpers.ts";

const D = (start: number, end: number): Interval => ({ start, end, kind: "definite" });
const P = (start: number, end: number): Interval => ({ start, end, kind: "possible" });
const day = (d: string, ivs: Interval[], status: DaySchedule["status"] = "schedule"): DaySchedule => ({
  day: d,
  status,
  groups: { "1.1": ivs },
});
const user = { leadOffMin: 15, leadOnMin: 10, notifyPossible: true };
const iso = (ms: number): string => new Date(ms).toISOString();

describe("buildBlocks", () => {
  it("joins an outage that crosses midnight into one block", () => {
    const blocks = buildBlocks([day("2026-11-27", [D(1320, 1440)]), day("2026-11-28", [D(0, 120), D(600, 660)])], "1.1");
    expect(blocks).toHaveLength(2);
    expect(blocks[0]!.start).toBe(kyiv("2026-11-27T22:00"));
    expect(blocks[0]!.end).toBe(kyiv("2026-11-28T02:00"));
    expect(blocks[0]!.openEnded).toBe(false);
    expect(formatBlockRange(blocks[0]!, "uk")).toBe("22:00–02:00 (завтра)");
  });

  it("marks a block ending at midnight before an unknown day as open-ended", () => {
    const [b] = buildBlocks([day("2026-11-27", [D(1320, 1440)]), day("2026-11-28", [], "waiting")], "1.1");
    expect(b!.openEnded).toBe(true);
    expect(formatBlockRange(b!, "uk")).toBe("22:00–24:00");
  });

  it("is not open-ended when the next day is known to be calm", () => {
    const [b] = buildBlocks([day("2026-11-27", [D(1320, 1440)]), day("2026-11-28", [], "no_outages")], "1.1");
    expect(b!.openEnded).toBe(false);
  });

  it("keeps definite + possible parts in one block", () => {
    const [b] = buildBlocks([day("2026-11-27", [D(690, 870), P(870, 900)])], "1.1");
    expect(b!.definite).toBe(true);
    expect(b!.parts.map((p) => p.kind)).toEqual(["definite", "possible"]);
    expect(b!.end).toBe(kyiv("2026-11-27T15:00"));
  });

  it("measures real duration across the spring-forward gap (02:00-05:00 is 2 real hours)", () => {
    const [b] = buildBlocks([day("2026-03-29", [D(120, 300)])], "1.1");
    expect(iso(b!.start)).toBe("2026-03-29T00:00:00.000Z");
    expect(iso(b!.end)).toBe("2026-03-29T02:00:00.000Z");
    expect((b!.end - b!.start) / 3_600_000).toBe(2);
  });

  it("measures real duration across the fall-back overlap (02:00-05:00 is 4 real hours)", () => {
    const [b] = buildBlocks([day("2026-10-25", [D(120, 300)])], "1.1");
    expect((b!.end - b!.start) / 3_600_000).toBe(4);
  });

  it("drops an interval lying entirely inside the skipped hour", () => {
    expect(buildBlocks([day("2026-03-29", [D(180, 210)])], "1.1")).toEqual([]);
  });
});

describe("planEvents", () => {
  const sched = [day("2026-11-27", [D(840, 960)]), day("2026-11-28", [], "no_outages")];

  it("plans 'off' N minutes before and 'on' M minutes before power returns", () => {
    const events = planEvents(buildBlocks(sched, "1.1"), user, kyiv("2026-11-27T10:00"));
    expect(events.map((e) => [e.type, iso(e.notifyAt), iso(e.expiresAt)])).toEqual([
      ["off", iso(kyiv("2026-11-27T13:45")), iso(kyiv("2026-11-27T14:00"))],
      ["on", iso(kyiv("2026-11-27T15:50")), iso(kyiv("2026-11-27T16:00"))],
    ]);
  });

  it("sends a late warning immediately when the schedule arrived after the ideal time", () => {
    const now = kyiv("2026-11-27T13:55");
    const [off] = planEvents(buildBlocks(sched, "1.1"), user, now);
    expect(off!.type).toBe("off");
    expect(off!.notifyAt).toBe(now);
  });

  it("skips events that already happened or are less than a minute away", () => {
    expect(planEvents(buildBlocks(sched, "1.1"), user, kyiv("2026-11-27T14:30")).map((e) => e.type)).toEqual(["on"]);
    expect(planEvents(buildBlocks(sched, "1.1"), user, kyiv("2026-11-27T15:59") + 30_000).map((e) => e.type)).toEqual([]);
  });

  it("respects disabled reminders and the 'possible outages' preference", () => {
    const possibleOnly = [day("2026-11-27", [P(840, 900)])];
    expect(planEvents(buildBlocks(possibleOnly, "1.1"), { ...user, notifyPossible: false }, kyiv("2026-11-27T10:00"))).toEqual([]);
    expect(planEvents(buildBlocks(sched, "1.1"), { ...user, leadOffMin: 0, leadOnMin: 0 }, kyiv("2026-11-27T10:00"))).toEqual([]);
  });

  it("does not promise power return for an open-ended block", () => {
    const open = [day("2026-11-27", [D(1320, 1440)]), day("2026-11-28", [], "waiting")];
    expect(planEvents(buildBlocks(open, "1.1"), user, kyiv("2026-11-27T10:00")).map((e) => e.type)).toEqual(["off"]);
  });

  it("notifies at the right real instant on a DST day", () => {
    // 05:00 local on 2026-03-29 is 02:00Z (EEST); 15 minutes before is 01:45Z.
    const events = planEvents(buildBlocks([day("2026-03-29", [D(300, 360)])], "1.1"), user, Date.parse("2026-03-28T12:00:00Z"));
    expect(iso(events[0]!.notifyAt)).toBe("2026-03-29T01:45:00.000Z");
  });
});
