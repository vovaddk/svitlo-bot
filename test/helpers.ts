import { readFileSync } from "node:fs";
import { join } from "node:path";
import { openDb } from "../src/db/db.ts";
import { Repo } from "../src/db/repo.ts";
import { HealthMonitor } from "../src/health/monitor.ts";
import { silentLogger } from "../src/logger.ts";
import { NotificationPlanner } from "../src/scheduler/service.ts";

export const fixture = (path: string): string => readFileSync(join(import.meta.dirname, "fixtures", path), "utf8");

/** 2026-11-27 10:00 in Kyiv (UTC+2 in winter). */
export const NOV27_10AM = Date.parse("2026-11-27T08:00:00Z");

export const kyiv = (iso: string): number => {
  // ISO local Kyiv time without offset, e.g. "2026-11-27T10:00".
  const winter = /-(1[12]|0[1-3])-/.test(iso) ? "+02:00" : "+03:00";
  return Date.parse(`${iso}:00${winter}`);
};

export class Clock {
  ms: number;
  constructor(ms: number) {
    this.ms = ms;
  }
  now = (): number => this.ms;
  advance(ms: number): void {
    this.ms += ms;
  }
}

export function setup(nowMs = NOV27_10AM) {
  const clock = new Clock(nowMs);
  const repo = new Repo(openDb(":memory:"));
  const alerts: string[] = [];
  const health = new HealthMonitor(repo, (t) => alerts.push(t), silentLogger, clock.now);
  const planner = new NotificationPlanner(repo, clock.now);
  return { clock, repo, alerts, health, planner };
}
