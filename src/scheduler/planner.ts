import type { User } from "../db/repo.ts";
import type { DaySchedule, OutageKind } from "../domain/model.ts";
import { addDays, wallClockToInstant, MINUTES_PER_DAY } from "../time/kyiv.ts";

/** A continuous stretch without (guaranteed) power, possibly spanning midnight. */
export interface OutageBlock {
  start: number; // epoch ms
  end: number; // epoch ms
  parts: { start: number; end: number; kind: OutageKind }[];
  /** True if any part is a definite outage. */
  definite: boolean;
  /** The block runs into a day whose schedule we do not know yet, so the end time is not final. */
  openEnded: boolean;
}

export type EventType = "off" | "on";

export interface PlannedEvent {
  type: EventType;
  /** When the outage starts (`off`) or power should return (`on`). */
  at: number;
  /** When to deliver the notification. */
  notifyAt: number;
  /** Deliver only until this moment; afterwards the notification is pointless. */
  expiresAt: number;
  leadMin: number;
  block: OutageBlock;
}

/** Joins a group's intervals across all known days into real-time outage blocks. */
export function buildBlocks(days: readonly DaySchedule[], groupId: string): OutageBlock[] {
  const sorted = [...days].sort((a, b) => a.day.localeCompare(b.day));
  const known = new Set(sorted.filter((d) => d.status !== "waiting").map((d) => d.day));

  const parts: OutageBlock["parts"] = [];
  for (const d of sorted) {
    if (d.status !== "schedule" && d.status !== "emergency") continue;
    for (const iv of d.groups[groupId] ?? []) {
      const start = wallClockToInstant(d.day, iv.start);
      const end = wallClockToInstant(d.day, iv.end);
      // Spring-forward can collapse an interval that lies entirely in the skipped hour.
      if (end > start) parts.push({ start, end, kind: iv.kind });
    }
  }
  parts.sort((a, b) => a.start - b.start);

  const blocks: OutageBlock[] = [];
  for (const p of parts) {
    const last = blocks.at(-1);
    if (last && p.start <= last.end) {
      last.end = Math.max(last.end, p.end);
      last.parts.push(p);
      last.definite ||= p.kind === "definite";
    } else {
      blocks.push({ start: p.start, end: p.end, parts: [p], definite: p.kind === "definite", openEnded: false });
    }
  }

  // A block that ends exactly at midnight of the last known day may continue into the unknown next day.
  for (const b of blocks) {
    for (const day of known) {
      if (b.end === wallClockToInstant(day, MINUTES_PER_DAY) && !known.has(addDays(day, 1))) b.openEnded = true;
    }
  }
  return blocks;
}

type PlannerUser = Pick<User, "leadOffMin" | "leadOnMin" | "notifyPossible">;

/** Minimum time before the event for a late notification to still make sense. */
const LATE_GRACE_MS = 60_000;

/**
 * Decides which notifications a subscriber should get for the given blocks.
 * If the ideal notification time has already passed (e.g. the schedule was
 * published 5 minutes before the outage) the notification is sent right away,
 * as long as the event itself is still at least a minute away.
 */
export function planEvents(blocks: readonly OutageBlock[], user: PlannerUser, nowMs: number): PlannedEvent[] {
  const events: PlannedEvent[] = [];
  for (const block of blocks) {
    if (!block.definite && !user.notifyPossible) continue;
    if (user.leadOffMin > 0) push("off", block.start, user.leadOffMin, block);
    if (user.leadOnMin > 0 && !block.openEnded) push("on", block.end, user.leadOnMin, block);
  }
  return events;

  function push(type: EventType, at: number, leadMin: number, block: OutageBlock): void {
    if (at - nowMs < LATE_GRACE_MS) return;
    const ideal = at - leadMin * 60_000;
    events.push({ type, at, notifyAt: Math.max(ideal, nowMs), expiresAt: at, leadMin, block });
  }
}

export function eventKey(subId: number, e: PlannedEvent): string {
  return `ev:${subId}:${e.type}:${e.at}:${e.leadMin}`;
}
