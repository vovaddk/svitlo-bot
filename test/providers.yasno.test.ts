import { describe, expect, it } from "vitest";
import { parseYasno, yasnoProvider } from "../src/providers/yasno.ts";
import { fixture } from "./helpers.ts";

describe("YASNO adapter (recorded 2026-11-27)", () => {
  it("parses Kyiv: 60 groups today, tomorrow still waiting", () => {
    const { days, warnings } = parseYasno(fixture("yasno/kyiv-902-2026-11-27.json"));
    expect(warnings).toEqual([]);
    expect(days.map((d) => [d.day, d.status])).toEqual([
      ["2026-11-27", "schedule"],
      ["2026-11-28", "waiting"],
    ]);
    const today = days[0]!;
    expect(Object.keys(today.groups)).toHaveLength(60);
    expect(today.groups["1.1"]).toEqual([
      { start: 330, end: 540, kind: "definite" },
      { start: 870, end: 1170, kind: "definite" },
    ]);
    expect(today.sourceUpdatedAt).toBe("2026-11-26T22:45:01+00:00");
    expect(days[1]!.groups).toEqual({});
  });

  it("exposes one request per region/DSO", () => {
    expect(yasnoProvider.requests().map((r) => r.url)).toEqual([
      "https://app.yasno.ua/api/blackout-service/public/shutdowns/regions/25/dsos/902/planned-outages",
    ]);
  });

  const day = (slots: unknown[], status = "ScheduleApplies") => ({
    slots,
    date: "2026-11-27T00:00:00+02:00",
    status,
  });

  it("maps possible outages and merges adjacent slots", () => {
    const body = JSON.stringify({
      "1.1": {
        today: day([
          { start: 0, end: 60, type: "Definite" },
          { start: 60, end: 120, type: "Definite" },
          { start: 120, end: 180, type: "Possible" },
          { start: 180, end: 1440, type: "NotPlanned" },
        ]),
      },
    });
    expect(parseYasno(body).days[0]!.groups["1.1"]).toEqual([
      { start: 0, end: 120, kind: "definite" },
      { start: 120, end: 180, kind: "possible" },
    ]);
  });

  it("keeps going on an unknown slot type but reports it", () => {
    const body = JSON.stringify({ "1.1": { today: day([{ start: 60, end: 120, type: "Mystery" }]) } });
    const res = parseYasno(body);
    expect(res.days[0]!.groups["1.1"]).toEqual([{ start: 60, end: 120, kind: "possible" }]);
    expect(res.warnings[0]).toMatch(/unknown slot type "Mystery"/);
  });

  it("maps 'no outages', sub-queues and outages running until midnight", () => {
    const body = JSON.stringify({
      "1.1": { today: day([{ start: 1320, end: 1440, type: "Definite" }]), tomorrow: { slots: [], date: "2026-11-28T00:00:00+02:00", status: "NoOutages" } },
      "1.2": { today: day([{ start: 0, end: 1440, type: "NotPlanned" }]), tomorrow: { slots: [], date: "2026-11-28T00:00:00+02:00", status: "NoOutages" } },
    });
    const { days } = parseYasno(body);
    expect(days[0]!.groups).toEqual({ "1.1": [{ start: 1320, end: 1440, kind: "definite" }], "1.2": [] });
    expect(days[1]).toMatchObject({ day: "2026-11-28", status: "no_outages", groups: {} });
  });

  it("maps emergency status", () => {
    const body = JSON.stringify({ "1.1": { today: day([], "EmergencyShutdowns") } });
    expect(parseYasno(body).days[0]!.status).toBe("emergency");
  });

  it.each([
    ["not JSON", "<html>Incapsula</html>", /not JSON/],
    ["array instead of object", "[]", /unexpected shape/],
    ["renamed field", JSON.stringify({ "1.1": { today: { intervals: [], date: "x", status: "y" } } }), /unexpected shape/],
    ["unknown status", JSON.stringify({ "1.1": { today: day([], "SomethingNew") } }), /unknown day status/],
    ["odd group key", JSON.stringify({ "Group A": { today: day([]) } }), /unexpected group key/],
    ["inverted slot", JSON.stringify({ "1.1": { today: day([{ start: 120, end: 60, type: "Definite" }]) } }), /empty slot/],
  ])("fails loudly on layout change: %s", (_name, body, error) => {
    expect(() => parseYasno(body)).toThrow(error);
  });
});
