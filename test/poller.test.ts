import { describe, expect, it } from "vitest";
import type { FetchOutcome } from "../src/fetch/politeFetcher.ts";
import { FixtureFetcher } from "../src/fixtureMode.ts";
import { silentLogger } from "../src/logger.ts";
import { pollProvider, type Fetcher } from "../src/poller.ts";
import { cherkasyProvider } from "../src/providers/cherkasy.ts";
import { khmelnytskyiProvider } from "../src/providers/khmelnytskyi.ts";
import { loeProvider } from "../src/providers/loe.ts";
import { yasnoProvider } from "../src/providers/yasno.ts";
import { kyiv, setup } from "./helpers.ts";

/** Serves whatever body the test puts in `bodies`, always as fresh content. */
class MapFetcher implements Fetcher {
  bodies = new Map<string, string>();
  fail: Error | null = null;
  fetch(url: string): Promise<FetchOutcome> {
    if (this.fail) return Promise.reject(this.fail);
    const body = this.bodies.get(url);
    return body === undefined ? Promise.reject(new Error(`no body for ${url}`)) : Promise.resolve({ kind: "fresh", body });
  }
}

const loeToday = (lines: string, date = "27.11.2026") =>
  JSON.stringify({ id: 238, name: "Today", rawHtml: `<div><p><b>Графік погодинних відключень на ${date}</b></p>${lines}</div>` });
const LOE_TODAY = "https://api.loe.lviv.ua/api/menu_items/238";
const LOE_TOMORROW = "https://api.loe.lviv.ua/api/menu_items/256";
const twelveGroups = (override: Record<string, string> = {}) =>
  ["1.1", "1.2", "2.1", "2.2", "3.1", "3.2", "4.1", "4.2", "5.1", "5.2", "6.1", "6.2"]
    .map((g) => `<p>Група ${g}. ${override[g] ?? "Електроенергії немає з 14:00 до 16:00."}</p>`)
    .join("");

function world(now = kyiv("2026-11-27T10:00")) {
  const w = setup(now);
  const fetcher = new MapFetcher();
  const deps = { repo: w.repo, fetcher, health: w.health, planner: w.planner, logger: silentLogger, now: w.clock.now };
  return { ...w, fetcher, deps };
}

describe("pollProvider: end to end against recorded fixtures", () => {
  it("loads every provider's fixtures into the store", async () => {
    const w = setup(kyiv("2026-11-27T10:00"));
    const deps = { repo: w.repo, fetcher: new FixtureFetcher(), health: w.health, planner: w.planner, logger: silentLogger, now: w.clock.now };
    for (const p of [yasnoProvider, loeProvider, khmelnytskyiProvider, cherkasyProvider]) {
      const r = await pollProvider(p, deps);
      expect(r.error).toBeUndefined();
    }
    expect(w.repo.getSchedule("kyiv").map((d) => d.status)).toEqual(["schedule", "waiting"]);
    expect(Object.keys(w.repo.getSchedule("lviv")[0]!.groups)).toHaveLength(12);
    // Recorded on the 28th: the 27th and 28th, both 12 sub-queues.
    expect(w.repo.getSchedule("khmelnytskyi").map((d) => [d.day, Object.keys(d.groups).length])).toEqual([
      ["2026-11-27", 12],
      ["2026-11-28", 12],
    ]);
    // Cherkasy goes through discovery: news list -> three schedule posts.
    const cherkasy = w.repo.getSchedule("cherkasy");
    expect(cherkasy.map((d) => d.day)).toEqual(["2026-11-27", "2026-11-28"]);
    expect(cherkasy[0]!.groups["1.1"]).toEqual([
      { start: 480, end: 600, kind: "definite" },
      { start: 780, end: 960, kind: "definite" },
      { start: 1140, end: 1320, kind: "definite" },
    ]);
    expect(w.alerts).toEqual([]);

    // Second poll: all sources answer 304, nothing is re-parsed.
    const again = await pollProvider(yasnoProvider, deps);
    expect(again.skipped).toBe(true);
  });
});

describe("pollProvider: change detection", () => {
  it("does not notify on the first load, then notifies only about real changes", async () => {
    const w = world();
    const user = w.repo.ensureUser(1, "uk", w.clock.ms);
    w.repo.addSubscription(user.id, "lviv", "1.1", "Дім", w.clock.ms);
    w.repo.updateUser(user.id, { leadOffMin: 0, leadOnMin: 0 }); // only change messages in this test

    w.fetcher.bodies.set(LOE_TODAY, loeToday(twelveGroups()));
    w.fetcher.bodies.set(LOE_TOMORROW, JSON.stringify({ id: 256, name: "Tomorrow", rawHtml: "" }));
    const first = await pollProvider(loeProvider, w.deps);
    expect(first.notificationsQueued).toBe(0);

    // Same content again: no news.
    w.clock.advance(5 * 60_000);
    expect((await pollProvider(loeProvider, w.deps)).notificationsQueued).toBe(0);

    // Another group's schedule moves: still nothing for our subscriber.
    w.fetcher.bodies.set(LOE_TODAY, loeToday(twelveGroups({ "6.2": "Електроенергії немає з 18:00 до 20:00." })));
    expect((await pollProvider(loeProvider, w.deps)).notificationsQueued).toBe(0);

    // Our group moves: one message.
    w.fetcher.bodies.set(
      LOE_TODAY,
      loeToday(twelveGroups({ "1.1": "Електроенергії немає з 15:00 до 17:00.", "6.2": "Електроенергії немає з 18:00 до 20:00." })),
    );
    const changed = await pollProvider(loeProvider, w.deps);
    expect(changed.notificationsQueued).toBe(1);

    // Tomorrow published with an outage for us: one more message.
    w.fetcher.bodies.set(LOE_TOMORROW, loeToday(twelveGroups(), "28.11.2026"));
    expect((await pollProvider(loeProvider, w.deps)).notificationsQueued).toBe(1);
    expect(w.repo.getSchedule("lviv").map((d) => d.day)).toEqual(["2026-11-27", "2026-11-28"]);
  });

  it("keeps the old schedule and alerts the admin on a layout change", async () => {
    const w = world();
    w.fetcher.bodies.set(LOE_TODAY, loeToday(twelveGroups()));
    w.fetcher.bodies.set(LOE_TOMORROW, JSON.stringify({ id: 256, name: "Tomorrow", rawHtml: "" }));
    await pollProvider(loeProvider, w.deps);

    w.fetcher.bodies.set(LOE_TODAY, JSON.stringify({ id: 238, name: "Today", rawHtml: "<div><p>Новий дизайн!</p></div>" }));
    const r = await pollProvider(loeProvider, w.deps);
    expect(r.error).toMatch(/parse error: LOE: schedule header not found/);
    expect(w.alerts).toHaveLength(1);
    expect(w.alerts[0]).toMatch(/returned unusable data/);
    expect(w.repo.getSchedule("lviv")[0]!.groups["1.1"]).toEqual([{ start: 840, end: 960, kind: "definite" }]);
  });

  it("rejects implausible data (group count collapses) without touching the store", async () => {
    const w = world();
    w.fetcher.bodies.set(LOE_TODAY, loeToday(twelveGroups()));
    w.fetcher.bodies.set(LOE_TOMORROW, JSON.stringify({ id: 256, name: "Tomorrow", rawHtml: "" }));
    await pollProvider(loeProvider, w.deps);

    w.fetcher.bodies.set(LOE_TODAY, loeToday("<p>Група 1.1. Електроенергії немає з 00:00 до 24:00.</p>"));
    const r = await pollProvider(loeProvider, w.deps);
    expect(r.error).toMatch(/group count dropped from 12 to 1/);
    expect(Object.keys(w.repo.getSchedule("lviv")[0]!.groups)).toHaveLength(12);
    expect(w.alerts[0]).toMatch(/unusable data/);
  });

  it("alerts after repeated network failures and announces recovery", async () => {
    const w = world();
    w.fetcher.fail = new Error("HTTP 503");
    for (let i = 0; i < 2; i++) await pollProvider(loeProvider, w.deps);
    expect(w.alerts).toHaveLength(0);
    await pollProvider(loeProvider, w.deps);
    expect(w.alerts[0]).toMatch(/is failing.*3x/s);

    w.fetcher.fail = null;
    w.fetcher.bodies.set(LOE_TODAY, loeToday(twelveGroups()));
    w.fetcher.bodies.set(LOE_TOMORROW, JSON.stringify({ id: 256, name: "Tomorrow", rawHtml: "" }));
    await pollProvider(loeProvider, w.deps);
    expect(w.alerts.at(-1)).toMatch(/recovered/);
  });

  it("checks staleness for the admin", () => {
    const w = world();
    w.health.recordSuccess("loe");
    w.clock.advance(4 * 60 * 60_000);
    w.health.checkStaleness(["loe"]);
    expect(w.alerts[0]).toMatch(/no valid data for 4\.0 h/);
    expect(w.health.isStale("loe")).toBe(true);
  });

  it("keeps today's data when a one-day item switches to tomorrow", async () => {
    const w = world(kyiv("2026-11-27T21:00"));
    w.fetcher.bodies.set(LOE_TODAY, loeToday(twelveGroups()));
    w.fetcher.bodies.set(LOE_TOMORROW, JSON.stringify({ id: 256, name: "Tomorrow", rawHtml: "" }));
    await pollProvider(loeProvider, w.deps);
    w.fetcher.bodies.set(LOE_TODAY, loeToday(twelveGroups(), "28.11.2026"));
    await pollProvider(loeProvider, w.deps);
    expect(w.repo.getSchedule("lviv").map((d) => d.day)).toEqual(["2026-11-27", "2026-11-28"]);
  });
});
