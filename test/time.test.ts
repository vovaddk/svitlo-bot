import { describe, expect, it } from "vitest";
import {
  addDays,
  dayKeyOf,
  daysBetween,
  formatMinute,
  minuteOfDay,
  parseDottedDate,
  parseHhMm,
  realDayLengthMinutes,
  wallClockToInstant,
} from "../src/time/kyiv.ts";

const iso = (ms: number): string => new Date(ms).toISOString();

describe("Europe/Kyiv time helpers", () => {
  it("maps wall-clock minutes to instants in winter (UTC+2) and summer (UTC+3)", () => {
    expect(iso(wallClockToInstant("2026-11-27", 10 * 60))).toBe("2026-11-27T08:00:00.000Z");
    expect(iso(wallClockToInstant("2026-07-15", 10 * 60))).toBe("2026-07-15T07:00:00.000Z");
  });

  it("treats 24:00 as midnight of the next day", () => {
    expect(wallClockToInstant("2026-11-27", 1440)).toBe(wallClockToInstant("2026-11-28", 0));
    expect(iso(wallClockToInstant("2026-12-31", 1440))).toBe("2026-12-31T22:00:00.000Z");
  });

  it("handles the spring-forward gap (2026-03-29, 03:00 -> 04:00)", () => {
    expect(realDayLengthMinutes("2026-03-29")).toBe(23 * 60);
    // 02:59 EET is the last minute before the jump...
    expect(iso(wallClockToInstant("2026-03-29", 2 * 60 + 59))).toBe("2026-03-29T00:59:00.000Z");
    // ...03:00 and 03:30 do not exist and resolve to the first instant after the gap: 04:00 EEST.
    expect(iso(wallClockToInstant("2026-03-29", 3 * 60))).toBe("2026-03-29T01:00:00.000Z");
    expect(iso(wallClockToInstant("2026-03-29", 3 * 60 + 30))).toBe("2026-03-29T01:00:00.000Z");
    expect(iso(wallClockToInstant("2026-03-29", 4 * 60))).toBe("2026-03-29T01:00:00.000Z");
  });

  it("handles the fall-back overlap (2026-10-25, 04:00 -> 03:00) by taking the earlier occurrence", () => {
    expect(realDayLengthMinutes("2026-10-25")).toBe(25 * 60);
    expect(iso(wallClockToInstant("2026-10-25", 3 * 60 + 30))).toBe("2026-10-25T00:30:00.000Z");
    expect(iso(wallClockToInstant("2026-10-25", 4 * 60))).toBe("2026-10-25T02:00:00.000Z");
  });

  it("a normal day is 24 hours long", () => {
    expect(realDayLengthMinutes("2026-11-27")).toBe(1440);
  });

  it("uses the Kyiv calendar day, not the UTC one", () => {
    expect(dayKeyOf(Date.parse("2026-11-27T21:59:00Z"))).toBe("2026-11-27"); // 23:59 Kyiv
    expect(dayKeyOf(Date.parse("2026-11-27T22:00:00Z"))).toBe("2026-11-28"); // 00:00 Kyiv
    expect(dayKeyOf(Date.parse("2026-07-15T21:30:00Z"))).toBe("2026-07-16"); // 00:30 Kyiv (UTC+3)
    expect(minuteOfDay(Date.parse("2026-11-27T22:30:00Z"))).toBe(30);
  });

  it("does calendar arithmetic across DST and month ends", () => {
    expect(addDays("2026-03-28", 1)).toBe("2026-03-29");
    expect(addDays("2026-03-29", 1)).toBe("2026-03-30");
    expect(addDays("2026-10-24", 2)).toBe("2026-10-26");
    expect(addDays("2026-12-31", 1)).toBe("2027-01-01");
    expect(daysBetween("2026-03-28", "2026-03-30")).toBe(2);
    expect(daysBetween("2026-10-26", "2026-10-24")).toBe(-2);
  });

  it("parses source time formats", () => {
    expect(parseHhMm("08:30")).toBe(510);
    expect(parseHhMm("24:00")).toBe(1440);
    expect(() => parseHhMm("24:30")).toThrow();
    expect(() => parseHhMm("8.30")).toThrow();
    expect(parseDottedDate("Графік на 27.11.2026")).toBe("2026-11-27");
    expect(() => parseDottedDate("31.02.2026")).toThrow();
    expect(formatMinute(1440)).toBe("24:00");
  });
});
