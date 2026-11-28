import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { openDb } from "../src/db/db.ts";
import { Repo } from "../src/db/repo.ts";
import type { DaySchedule, Interval } from "../src/domain/model.ts";
import { silentLogger } from "../src/logger.ts";
import { Dispatcher, SendError, type OutgoingMessage, type Sender } from "../src/notify/dispatcher.ts";
import { inQuietHours } from "../src/notify/messages.ts";
import { SendThrottle } from "../src/notify/throttle.ts";
import { NotificationPlanner } from "../src/scheduler/service.ts";
import { Clock, kyiv, setup } from "./helpers.ts";

const D = (start: number, end: number): Interval => ({ start, end, kind: "definite" });
const day = (d: string, groups: Record<string, Interval[]>, status: DaySchedule["status"] = "schedule"): DaySchedule => ({
  day: d,
  status,
  groups,
});

class FakeSender implements Sender {
  sent: OutgoingMessage[] = [];
  failWith: Error | null = null;
  send(msg: OutgoingMessage): Promise<void> {
    if (this.failWith) return Promise.reject(this.failWith);
    this.sent.push(msg);
    return Promise.resolve();
  }
}

const instantThrottle = (clock: Clock) =>
  new SendThrottle({ now: clock.now, sleep: (ms) => (clock.advance(ms), Promise.resolve()) });

function world(nowMs = kyiv("2026-11-27T10:00")) {
  const w = setup(nowMs);
  const user = w.repo.ensureUser(100, "uk", nowMs);
  w.repo.replaceSchedule("kyiv", [day("2026-11-27", { "1.1": [D(840, 960)] }), day("2026-11-28", {}, "waiting")], "2026-11-27", nowMs);
  const sub = w.repo.addSubscription(user.id, "kyiv", "1.1", "Дім", nowMs);
  const sender = new FakeSender();
  const dispatcher = new Dispatcher(w.repo, sender, instantThrottle(w.clock), silentLogger, w.clock.now);
  return { ...w, user, sub, sender, dispatcher };
}

describe("NotificationPlanner (persistent jobs)", () => {
  it("creates reminder jobs and is idempotent", () => {
    const w = world();
    w.planner.syncSubscription(w.sub, w.user);
    w.planner.syncSubscription(w.sub, w.user);
    expect(w.repo.countJobs("pending")).toBe(2); // off at 13:45, on at 15:50
  });

  it("re-plans when the schedule changes: old reminders cancelled, new ones added", () => {
    const w = world();
    w.planner.syncAll();
    w.repo.replaceSchedule("kyiv", [day("2026-11-27", { "1.1": [D(900, 960)] })], "2026-11-27", w.clock.ms);
    w.planner.syncRegion("kyiv");
    expect(w.repo.countJobs("pending")).toBe(2);
    expect(w.repo.countJobs("cancelled")).toBe(1); // the old 13:45 'off'; the 'on' reminder is unchanged
    const due = w.repo.dueJobs(kyiv("2026-11-27T23:00"), 10);
    expect(due.map((j) => new Date(j.runAt).toISOString())).toEqual([
      new Date(kyiv("2026-11-27T14:45")).toISOString(),
      new Date(kyiv("2026-11-27T15:50")).toISOString(),
    ]);
  });

  it("never re-sends a delivered reminder after re-planning", async () => {
    const w = world();
    w.planner.syncAll();
    w.clock.ms = kyiv("2026-11-27T13:45");
    await w.dispatcher.tick();
    expect(w.sender.sent).toHaveLength(1);
    w.planner.syncAll(); // e.g. hourly housekeeping
    await w.dispatcher.tick();
    expect(w.sender.sent).toHaveLength(1);
  });

  it("re-plans with the user's new lead time", () => {
    const w = world();
    w.planner.syncAll();
    w.repo.updateUser(w.user.id, { leadOffMin: 60 });
    w.planner.syncUser(w.user.id);
    const offJob = w.repo.dueJobs(kyiv("2026-11-27T13:00"), 10);
    expect(offJob.map((j) => new Date(j.runAt).toISOString())).toEqual([new Date(kyiv("2026-11-27T13:00")).toISOString()]);
  });

  it("queues change notifications only for affected, opted-in subscribers", () => {
    const w = world();
    const other = w.repo.ensureUser(200, "en", w.clock.ms);
    w.repo.addSubscription(other.id, "kyiv", "2.1", "Office", w.clock.ms);
    const optedOut = w.repo.ensureUser(300, "uk", w.clock.ms);
    w.repo.addSubscription(optedOut.id, "kyiv", "1.1", "Дача", w.clock.ms);
    w.repo.updateUser(optedOut.id, { notifyChanges: false });

    const queued = w.planner.enqueueChanges("kyiv", [
      { day: "2026-11-28", groupId: "1.1", type: "published", before: null, after: { status: "schedule", intervals: [D(60, 120)] } },
      // "Published, no outages" is not worth a message.
      { day: "2026-11-28", groupId: "2.1", type: "published", before: null, after: { status: "schedule", intervals: [] } },
    ]);
    expect(queued).toBe(1);
    // Same change again (e.g. the next poll) must not duplicate the message.
    w.planner.enqueueChanges("kyiv", [
      { day: "2026-11-28", groupId: "1.1", type: "published", before: null, after: { status: "schedule", intervals: [D(60, 120)] } },
    ]);
    expect(w.repo.countJobs("pending")).toBe(1);
  });
});

describe("Dispatcher", () => {
  it("delivers due jobs with the right text and marks them done", async () => {
    const w = world();
    w.planner.syncAll();
    w.clock.ms = kyiv("2026-11-27T13:45");
    expect(await w.dispatcher.tick()).toBe(1);
    expect(w.sender.sent[0]!.html).toContain("Через 15 хв відключення");
    expect(w.sender.sent[0]!.html).toContain("14:00–16:00");
    expect(w.sender.sent[0]!.silent).toBe(false);
    expect(w.repo.countJobs("done")).toBe(1);
  });

  it("skips reminders that expired while the bot was down", async () => {
    const w = world();
    w.planner.syncAll();
    w.clock.ms = kyiv("2026-11-27T14:30"); // outage already started
    await w.dispatcher.tick();
    expect(w.sender.sent).toHaveLength(0);
    expect(w.repo.countJobs("skipped")).toBe(1);
  });

  it("sends silently during quiet hours", async () => {
    const w = world();
    w.repo.updateUser(w.user.id, { quietStart: 13 * 60, quietEnd: 14 * 60 });
    w.planner.syncAll();
    w.clock.ms = kyiv("2026-11-27T13:45");
    await w.dispatcher.tick();
    expect(w.sender.sent[0]!.silent).toBe(true);
  });

  it("deactivates users who blocked the bot and cancels their jobs", async () => {
    const w = world();
    w.planner.syncAll();
    w.clock.ms = kyiv("2026-11-27T13:45");
    w.sender.failWith = new SendError("Forbidden: bot was blocked by the user", { permanent: true });
    await w.dispatcher.tick();
    expect(w.repo.getUser(w.user.id)!.active).toBe(false);
    expect(w.repo.countJobs("pending")).toBe(0);
  });

  it("retries transient failures with backoff and honours 429 retry_after", async () => {
    const w = world();
    w.planner.syncAll();
    w.clock.ms = kyiv("2026-11-27T13:45");
    w.sender.failWith = new SendError("Too Many Requests", { retryAfterSec: 30 });
    await w.dispatcher.tick();
    const job = w.repo.dueJobs(kyiv("2026-11-27T13:50"), 10)[0]!;
    expect(job.attempts).toBe(1);
    expect(job.runAt).toBe(kyiv("2026-11-27T13:45") + 30_000);
    w.sender.failWith = null;
    w.clock.ms = job.runAt;
    await w.dispatcher.tick();
    expect(w.sender.sent).toHaveLength(1);
  });
});

describe("persistence across restarts", () => {
  let dir: string | null = null;
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = null;
  });

  it("keeps pending jobs in the database file and delivers them after a restart", async () => {
    dir = mkdtempSync(join(tmpdir(), "svitlo-bot-test-"));
    const file = join(dir, "bot.db");
    const t0 = kyiv("2026-11-27T10:00");

    // First process: plan reminders, then "crash".
    {
      const db = openDb(file);
      const repo = new Repo(db);
      const user = repo.ensureUser(1, "uk", t0);
      repo.replaceSchedule("lviv", [day("2026-11-27", { "4.2": [D(840, 1050)] })], "2026-11-27", t0);
      const sub = repo.addSubscription(user.id, "lviv", "4.2", "Офіс", t0);
      new NotificationPlanner(repo, () => t0).syncSubscription(sub, user);
      db.close();
    }

    // Second process, later: nothing is re-planned, the jobs are simply there.
    const clock = new Clock(kyiv("2026-11-27T13:45"));
    const db = openDb(file);
    const repo = new Repo(db);
    expect(repo.countJobs("pending")).toBe(2);
    const sender = new FakeSender();
    await new Dispatcher(repo, sender, instantThrottle(clock), silentLogger, clock.now).tick();
    expect(sender.sent.map((m) => m.chatId)).toEqual([1]);
    db.close();
  });
});

describe("SendThrottle", () => {
  it("spaces messages to one chat and caps the global rate", async () => {
    const clock = new Clock(0);
    const throttle = new SendThrottle({
      globalPerSecond: 25,
      perChatIntervalMs: 1100,
      now: clock.now,
      sleep: (ms) => (clock.advance(ms), Promise.resolve()),
    });
    const times: number[] = [];
    for (let i = 0; i < 3; i++) {
      await throttle.acquire(42);
      times.push(clock.ms);
    }
    expect(times).toEqual([0, 1100, 2200]);

    const start = clock.ms;
    for (let chat = 0; chat < 50; chat++) await throttle.acquire(1000 + chat);
    // 50 distinct chats at 25/s take at least ~2 seconds.
    expect(clock.ms - start).toBeGreaterThanOrEqual(1960);
  });

  it("pauses everything after a 429", async () => {
    const clock = new Clock(0);
    const throttle = new SendThrottle({ now: clock.now, sleep: (ms) => (clock.advance(ms), Promise.resolve()) });
    throttle.pause(5);
    await throttle.acquire(1);
    expect(clock.ms).toBe(5000);
  });
});

describe("quiet hours", () => {
  it("handles windows that wrap midnight", () => {
    expect(inQuietHours(23 * 60, 22 * 60, 7 * 60)).toBe(true);
    expect(inQuietHours(3 * 60, 22 * 60, 7 * 60)).toBe(true);
    expect(inQuietHours(7 * 60, 22 * 60, 7 * 60)).toBe(false);
    expect(inQuietHours(12 * 60, 22 * 60, 7 * 60)).toBe(false);
    expect(inQuietHours(12 * 60, null, null)).toBe(false);
  });
});
