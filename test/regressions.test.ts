/**
 * Regression tests for issues found in the independent code review.
 */
import { describe, expect, it } from "vitest";
import type { FetchOutcome } from "../src/fetch/politeFetcher.ts";
import { isAllowed, parseRobots } from "../src/fetch/robots.ts";
import { silentLogger } from "../src/logger.ts";
import { Dispatcher, SendError, type OutgoingMessage, type Sender } from "../src/notify/dispatcher.ts";
import { SendThrottle } from "../src/notify/throttle.ts";
import { pollProvider, type Fetcher } from "../src/poller.ts";
import { loeProvider } from "../src/providers/loe.ts";
import { Clock, kyiv, setup } from "./helpers.ts";

const LOE_TODAY = "https://api.loe.lviv.ua/api/menu_items/238";
const LOE_TOMORROW = "https://api.loe.lviv.ua/api/menu_items/256";
const groups = ["1.1", "1.2", "2.1", "2.2", "3.1", "3.2", "4.1", "4.2", "5.1", "5.2", "6.1", "6.2"];
const loeBody = (count: number) =>
  JSON.stringify({
    id: 238,
    name: "Today",
    rawHtml:
      "<p>Графік погодинних відключень на 27.11.2026</p>" +
      groups
        .slice(0, count)
        .map((g) => `<p>Група ${g}. Електроенергії немає з 14:00 до 16:00.</p>`)
        .join(""),
  });

/** Returns a configurable outcome kind, like a server answering 304 for an unchanged body. */
class KindFetcher implements Fetcher {
  bodies = new Map<string, string>();
  kind: "fresh" | "not-modified" | "cached" = "fresh";
  fetch(url: string): Promise<FetchOutcome> {
    return Promise.resolve({ kind: this.kind, body: this.bodies.get(url) ?? "" });
  }
}

describe("review regressions", () => {
  it("retries a rejected body on 304 instead of reporting a false recovery", async () => {
    const w = setup(kyiv("2026-11-27T10:00"));
    const fetcher = new KindFetcher();
    const deps = { repo: w.repo, fetcher, health: w.health, planner: w.planner, logger: silentLogger, now: w.clock.now };
    fetcher.bodies.set(LOE_TOMORROW, JSON.stringify({ id: 256, name: "Tomorrow", rawHtml: "" }));
    fetcher.bodies.set(LOE_TODAY, loeBody(12));
    expect((await pollProvider(loeProvider, deps)).error).toBeUndefined();

    // Implausible body (12 -> 1 groups) is rejected...
    fetcher.bodies.set(LOE_TODAY, loeBody(1));
    expect((await pollProvider(loeProvider, deps)).error).toMatch(/group count dropped/);
    // ...and the same body served again as 304 is re-checked, not waved through as healthy.
    fetcher.kind = "not-modified";
    w.clock.advance(5 * 60_000);
    expect((await pollProvider(loeProvider, deps)).error).toMatch(/group count dropped/);
    expect(w.alerts.some((a) => a.includes("recovered"))).toBe(false);

    // Accepted bodies are not re-parsed on 304.
    fetcher.kind = "fresh";
    fetcher.bodies.set(LOE_TODAY, loeBody(12));
    await pollProvider(loeProvider, deps);
    fetcher.kind = "not-modified";
    expect((await pollProvider(loeProvider, deps)).skipped).toBe(true);
  });

  it("announces a schedule that changes back to an earlier version (A -> B -> A)", () => {
    const w = setup(kyiv("2026-11-27T10:00"));
    const user = w.repo.ensureUser(1, "uk", w.clock.ms);
    w.repo.addSubscription(user.id, "lviv", "1.1", "Дім", w.clock.ms);
    const A = { status: "schedule" as const, intervals: [{ start: 840, end: 960, kind: "definite" as const }] };
    const B = { status: "schedule" as const, intervals: [{ start: 900, end: 960, kind: "definite" as const }] };
    const deliverAll = () => w.repo.dueJobs(w.clock.ms, 100).forEach((j) => w.repo.finishJob(j.id, "done", w.clock.ms));

    w.planner.enqueueChanges("lviv", [{ day: "2026-11-28", groupId: "1.1", type: "published", before: null, after: A }]);
    deliverAll();
    w.planner.enqueueChanges("lviv", [{ day: "2026-11-28", groupId: "1.1", type: "changed", before: A, after: B }]);
    deliverAll();
    expect(w.planner.enqueueChanges("lviv", [{ day: "2026-11-28", groupId: "1.1", type: "changed", before: B, after: A }])).toBe(1);
    expect(w.repo.countJobs("pending")).toBe(1);
  });

  it("escapes remote text in admin alerts and truncates before escaping", () => {
    const w = setup();
    w.health.recordSuccess("yasno", ['YASNO: unknown slot type "<b>x</b>"']);
    expect(w.alerts[0]).toContain("&lt;b&gt;x&lt;/b&gt;");
    w.health.recordFailure("loe", `${"a".repeat(499)}&`, true);
    expect(w.alerts[1]).toContain(`${"a".repeat(499)}&amp;</code>`);
  });

  it("limits repeated failure alerts by cooldown even when the error text varies", () => {
    const w = setup();
    for (let i = 0; i < 5; i++) {
      w.health.recordFailure("loe", `parse error at ${i}`, true);
      w.clock.advance(5 * 60_000);
    }
    expect(w.alerts).toHaveLength(1);
    w.clock.advance(60 * 60_000);
    w.health.recordFailure("loe", "parse error again", true);
    expect(w.alerts).toHaveLength(2);
  });

  it("keeps a retry backoff when the job is re-planned", async () => {
    const w = setup(kyiv("2026-11-27T10:00"));
    const user = w.repo.ensureUser(1, "uk", w.clock.ms);
    w.repo.replaceSchedule(
      "lviv",
      [{ day: "2026-11-27", status: "schedule", groups: { "1.1": [{ start: 840, end: 960, kind: "definite" }] } }],
      "2026-11-27",
      w.clock.ms,
    );
    w.repo.addSubscription(user.id, "lviv", "1.1", "Дім", w.clock.ms);
    w.planner.syncAll();
    const failing: Sender = { send: () => Promise.reject(new SendError("Too Many Requests", { retryAfterSec: 120 })) };
    const throttle = new SendThrottle({ now: w.clock.now, sleep: (ms) => (w.clock.advance(ms), Promise.resolve()) });
    w.clock.ms = kyiv("2026-11-27T13:45");
    await new Dispatcher(w.repo, failing, throttle, silentLogger, w.clock.now).tick();
    const before = w.repo.dueJobs(kyiv("2026-11-27T14:00"), 10).find((j) => j.attempts === 1)!;
    w.planner.syncAll(); // e.g. the next poll
    const after = w.repo.getJob(before.key)!;
    expect(after.runAt).toBe(before.runAt);
    expect(after.runAt).toBeGreaterThan(w.clock.ms);
  });

  it("honours a 429 pause that arrives while a send is already waiting", async () => {
    const clock = new Clock(0);
    let paused = false;
    const sleep = (ms: number): Promise<void> => {
      clock.advance(ms);
      if (!paused) {
        paused = true;
        throttle.pause(10); // a 429 arrives for another message during this wait
      }
      return Promise.resolve();
    };
    const throttle: SendThrottle = new SendThrottle({ now: clock.now, sleep, perChatIntervalMs: 1000 });
    await throttle.acquire(1);
    await throttle.acquire(1); // waits 1 s, then must also wait out the 10 s pause
    expect(clock.ms).toBeGreaterThanOrEqual(10_000);
  });

  it("ignores robots.txt groups with an empty User-agent value", () => {
    const rules = parseRobots("User-agent:\nDisallow: /\n\nUser-agent: *\nAllow: /\n", "svitlo-bot");
    expect(isAllowed(rules, "/api")).toBe(true);
  });
});

describe("blocked users", () => {
  it("are reactivated when they talk to the bot again", async () => {
    const { createBot } = await import("../src/bot/app.ts");
    const w = setup(kyiv("2026-11-27T10:00"));
    w.repo.replaceSchedule(
      "lviv",
      [{ day: "2026-11-27", status: "schedule", groups: { "1.1": [{ start: 840, end: 960, kind: "definite" }] } }],
      "2026-11-27",
      w.clock.ms,
    );
    w.repo.ensureUser(42, "uk", w.clock.ms);
    w.repo.addSubscription(42, "lviv", "1.1", "Дім", w.clock.ms);
    w.repo.updateUser(42, { active: false });

    const bot = createBot("999:TEST", {
      repo: w.repo,
      planner: w.planner,
      health: w.health,
      logger: silentLogger,
      now: w.clock.now,
      botInfo: { id: 999, is_bot: true, first_name: "B", username: "b_bot" } as never,
    });
    const sent: OutgoingMessage[] = [];
    bot.api.config.use(() => Promise.resolve({ ok: true as const, result: { message_id: 1, date: 0, chat: { id: 42, type: "private" } } as never }));
    const chat = { id: 42, type: "private" as const, first_name: "O" };
    const from = { id: 42, is_bot: false, first_name: "O" };

    await bot.handleUpdate({
      update_id: 1,
      message: { message_id: 1, date: 0, chat, from, text: "/start", entities: [{ type: "bot_command", offset: 0, length: 6 }] },
    });
    expect(w.repo.getUser(42)!.active).toBe(true);
    expect(w.repo.countJobs("pending")).toBe(2);

    const member = (status: "kicked" | "member") => ({
      chat,
      from,
      date: 0,
      old_chat_member: { status: "member", user: { id: 999, is_bot: true, first_name: "B" } },
      new_chat_member: status === "kicked"
        ? { status, until_date: 0, user: { id: 999, is_bot: true, first_name: "B" } }
        : { status, user: { id: 999, is_bot: true, first_name: "B" } },
    });
    await bot.handleUpdate({ update_id: 2, my_chat_member: member("kicked") } as never);
    expect(w.repo.getUser(42)!.active).toBe(false);
    expect(w.repo.countJobs("pending")).toBe(0);
    await bot.handleUpdate({ update_id: 3, my_chat_member: member("member") } as never);
    expect(w.repo.getUser(42)!.active).toBe(true);
    expect(w.repo.countJobs("pending")).toBe(2);
    expect(sent).toEqual([]);
  });
});
