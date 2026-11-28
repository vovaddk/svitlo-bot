import { createHash } from "node:crypto";
import type { Repo, Subscription, User } from "../db/repo.ts";
import type { GroupChange } from "../domain/diff.ts";
import type { ChangePayload, EventPayload } from "../notify/messages.ts";
import { addDays, dayKeyOf, wallClockToInstant } from "../time/kyiv.ts";
import { buildBlocks, eventKey, planEvents } from "./planner.ts";

const CHANGE_TTL_MS = 6 * 60 * 60_000;

/**
 * Keeps the persistent `jobs` table in sync with stored schedules and user
 * settings. Every function here is idempotent: running it twice (or after a
 * restart) yields the same set of pending jobs and never re-sends a job that
 * was already delivered.
 */
export class NotificationPlanner {
  private readonly repo: Repo;
  private readonly now: () => number;

  constructor(repo: Repo, now: () => number = () => Date.now()) {
    this.repo = repo;
    this.now = now;
  }

  syncSubscription(sub: Subscription, user: User): void {
    const now = this.now();
    const desired = new Map<string, EventPayload & { runAt: number; expiresAt: number }>();
    if (user.active) {
      const blocks = buildBlocks(this.repo.getSchedule(sub.regionId), sub.groupId);
      for (const e of planEvents(blocks, user, now)) {
        desired.set(eventKey(sub.id, e), {
          type: e.type,
          subId: sub.id,
          regionId: sub.regionId,
          groupId: sub.groupId,
          label: sub.label,
          leadMin: e.leadMin,
          block: e.block,
          runAt: e.notifyAt,
          expiresAt: e.expiresAt,
        });
      }
    }
    const stale = this.repo.pendingJobKeysForSub(sub.id, "event").filter((k) => !desired.has(k));
    this.repo.cancelJobs(stale, now);
    for (const [key, { runAt, expiresAt, ...payload }] of desired) {
      this.repo.upsertJob(
        { key, kind: "event", userId: sub.userId, subId: sub.id, runAt, expiresAt, payload: JSON.stringify(payload) },
        now,
      );
    }
  }

  syncUser(userId: number): void {
    const user = this.repo.getUser(userId);
    if (!user) return;
    for (const sub of this.repo.listSubscriptions(userId)) this.syncSubscription(sub, user);
  }

  syncRegion(regionId: string): void {
    for (const sub of this.repo.subscriptionsForRegion(regionId)) {
      const user = this.repo.getUser(sub.userId);
      if (user) this.syncSubscription(sub, user);
    }
  }

  syncAll(): void {
    for (const sub of this.repo.allActiveSubscriptions()) {
      const user = this.repo.getUser(sub.userId);
      if (user) this.syncSubscription(sub, user);
    }
  }

  /** Queues "schedule published/changed" messages for everyone subscribed to an affected group. */
  enqueueChanges(regionId: string, changes: readonly GroupChange[]): number {
    if (changes.length === 0) return 0;
    const now = this.now();
    const today = dayKeyOf(now);
    let queued = 0;
    const byGroup = new Map<string, GroupChange[]>();
    for (const c of changes) byGroup.set(c.groupId, [...(byGroup.get(c.groupId) ?? []), c]);

    for (const sub of this.repo.subscriptionsForRegion(regionId)) {
      const user = this.repo.getUser(sub.userId);
      if (!user?.notifyChanges) continue;
      for (const c of byGroup.get(sub.groupId) ?? []) {
        // Don't announce "tomorrow published: no outages" in the middle of a calm day: only
        // schedules with outages, or revisions, are worth a message.
        if (c.type === "published" && c.after.intervals.length === 0 && c.after.status !== "emergency") continue;
        const payload: ChangePayload = {
          subId: sub.id,
          regionId,
          groupId: sub.groupId,
          label: sub.label,
          day: c.day,
          change: c.type,
          before: c.before,
          after: c.after,
        };
        const hash = createHash("sha1").update(JSON.stringify([c.before, c.after])).digest("hex").slice(0, 12);
        const dayEnd = c.day === today ? wallClockToInstant(addDays(today, 1), 0) : now + CHANGE_TTL_MS;
        this.repo.upsertJob(
          {
            key: `chg:${sub.id}:${c.day}:${hash}`,
            kind: "change",
            userId: sub.userId,
            subId: sub.id,
            runAt: now,
            expiresAt: Math.min(dayEnd, now + CHANGE_TTL_MS),
            payload: JSON.stringify(payload),
          },
          now,
        );
        queued++;
      }
    }
    return queued;
  }

  enqueueAdmin(adminId: number, text: string): void {
    const now = this.now();
    const hash = createHash("sha1").update(text).digest("hex").slice(0, 12);
    this.repo.upsertJob(
      {
        key: `admin:${now}:${hash}`,
        kind: "admin",
        userId: adminId,
        subId: null,
        runAt: now,
        expiresAt: now + 24 * 60 * 60_000,
        payload: JSON.stringify({ text }),
      },
      now,
    );
  }
}
