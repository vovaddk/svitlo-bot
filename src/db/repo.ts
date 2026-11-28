import type { DaySchedule, DayStatus, Interval } from "../domain/model.ts";
import type { DayKey } from "../time/kyiv.ts";
import { transaction, type Db } from "./db.ts";

export type Lang = "uk" | "en";

export interface User {
  id: number;
  lang: Lang;
  leadOffMin: number;
  leadOnMin: number;
  quietStart: number | null;
  quietEnd: number | null;
  notifyPossible: boolean;
  notifyChanges: boolean;
  active: boolean;
}

export interface Subscription {
  id: number;
  userId: number;
  regionId: string;
  groupId: string;
  label: string;
}

export type JobStatus = "pending" | "done" | "cancelled" | "skipped" | "failed";

export interface Job {
  id: number;
  key: string;
  kind: string;
  userId: number;
  subId: number | null;
  runAt: number;
  expiresAt: number;
  payload: string;
  status: JobStatus;
  attempts: number;
}

export interface NewJob {
  key: string;
  kind: string;
  userId: number;
  subId: number | null;
  runAt: number;
  expiresAt: number;
  payload: string;
}

export interface HttpCacheEntry {
  url: string;
  etag: string | null;
  lastModified: string | null;
  body: string | null;
  fetchedAt: number | null;
  freshUntil: number;
  failures: number;
  nextAttemptAt: number;
}

export interface SourceHealth {
  providerId: string;
  lastOkAt: number | null;
  lastAttemptAt: number | null;
  consecutiveFailures: number;
  lastError: string | null;
  alerting: boolean;
  lastAlertAt: number | null;
  /** Hash of the response bodies whose parsed data was last stored successfully. */
  acceptedHash: string | null;
}

type Row = Record<string, unknown>;

const num = (v: unknown): number => Number(v);
const numOrNull = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));
const strOrNull = (v: unknown): string | null => (typeof v === "string" ? v : typeof v === "number" ? String(v) : null);

function toUser(r: Row): User {
  return {
    id: num(r.id),
    lang: r.lang === "en" ? "en" : "uk",
    leadOffMin: num(r.lead_off_min),
    leadOnMin: num(r.lead_on_min),
    quietStart: numOrNull(r.quiet_start),
    quietEnd: numOrNull(r.quiet_end),
    notifyPossible: num(r.notify_possible) === 1,
    notifyChanges: num(r.notify_changes) === 1,
    active: num(r.active) === 1,
  };
}

function toSub(r: Row): Subscription {
  return {
    id: num(r.id),
    userId: num(r.user_id),
    regionId: String(r.region_id),
    groupId: String(r.group_id),
    label: String(r.label),
  };
}

function toJob(r: Row): Job {
  return {
    id: num(r.id),
    key: String(r.key),
    kind: String(r.kind),
    userId: num(r.user_id),
    subId: numOrNull(r.sub_id),
    runAt: num(r.run_at),
    expiresAt: num(r.expires_at),
    payload: String(r.payload),
    status: String(r.status) as JobStatus,
    attempts: num(r.attempts),
  };
}

/** Thin, synchronous data-access layer over node:sqlite. */
export class Repo {
  readonly db: Db;
  constructor(db: Db) {
    this.db = db;
  }

  // ---- users -------------------------------------------------------------

  ensureUser(id: number, lang: Lang, nowMs: number): User {
    this.db
      .prepare("INSERT INTO users (id, lang, created_at) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET active = 1")
      .run(id, lang, nowMs);
    return this.getUser(id) as User;
  }

  getUser(id: number): User | undefined {
    const r = this.db.prepare("SELECT * FROM users WHERE id = ?").get(id) as Row | undefined;
    return r && toUser(r);
  }

  updateUser(id: number, patch: Partial<Omit<User, "id">>): void {
    const cols: Record<keyof Omit<User, "id">, string> = {
      lang: "lang",
      leadOffMin: "lead_off_min",
      leadOnMin: "lead_on_min",
      quietStart: "quiet_start",
      quietEnd: "quiet_end",
      notifyPossible: "notify_possible",
      notifyChanges: "notify_changes",
      active: "active",
    };
    const sets: string[] = [];
    const values: (string | number | null)[] = [];
    for (const [k, v] of Object.entries(patch) as [keyof typeof cols, unknown][]) {
      sets.push(`${cols[k]} = ?`);
      values.push(typeof v === "boolean" ? (v ? 1 : 0) : (v as string | number | null));
    }
    if (sets.length === 0) return;
    this.db.prepare(`UPDATE users SET ${sets.join(", ")} WHERE id = ?`).run(...values, id);
  }

  countUsers(): { total: number; active: number } {
    const r = this.db.prepare("SELECT COUNT(*) AS total, COALESCE(SUM(active), 0) AS active FROM users").get() as Row;
    return { total: num(r.total), active: num(r.active) };
  }

  // ---- subscriptions -----------------------------------------------------

  addSubscription(userId: number, regionId: string, groupId: string, label: string, nowMs: number): Subscription {
    this.db
      .prepare(
        `INSERT INTO subscriptions (user_id, region_id, group_id, label, created_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(user_id, region_id, group_id) DO UPDATE SET label = excluded.label`,
      )
      .run(userId, regionId, groupId, label, nowMs);
    const r = this.db
      .prepare("SELECT * FROM subscriptions WHERE user_id = ? AND region_id = ? AND group_id = ?")
      .get(userId, regionId, groupId) as Row;
    return toSub(r);
  }

  getSubscription(id: number): Subscription | undefined {
    const r = this.db.prepare("SELECT * FROM subscriptions WHERE id = ?").get(id) as Row | undefined;
    return r && toSub(r);
  }

  listSubscriptions(userId: number): Subscription[] {
    return (this.db.prepare("SELECT * FROM subscriptions WHERE user_id = ? ORDER BY id").all(userId) as Row[]).map(toSub);
  }

  subscriptionsForRegion(regionId: string): Subscription[] {
    return (
      this.db
        .prepare(
          `SELECT s.* FROM subscriptions s JOIN users u ON u.id = s.user_id
           WHERE s.region_id = ? AND u.active = 1 ORDER BY s.id`,
        )
        .all(regionId) as Row[]
    ).map(toSub);
  }

  allActiveSubscriptions(): Subscription[] {
    return (
      this.db
        .prepare("SELECT s.* FROM subscriptions s JOIN users u ON u.id = s.user_id WHERE u.active = 1 ORDER BY s.id")
        .all() as Row[]
    ).map(toSub);
  }

  deleteSubscription(userId: number, subId: number): boolean {
    return transaction(this.db, () => {
      this.db.prepare("UPDATE jobs SET status = 'cancelled' WHERE sub_id = ? AND status = 'pending'").run(subId);
      const res = this.db.prepare("DELETE FROM subscriptions WHERE id = ? AND user_id = ?").run(subId, userId);
      return Number(res.changes) > 0;
    });
  }

  countSubscriptions(): number {
    return num((this.db.prepare("SELECT COUNT(*) AS n FROM subscriptions").get() as Row).n);
  }

  // ---- schedules ---------------------------------------------------------

  getSchedule(regionId: string): DaySchedule[] {
    const rows = this.db
      .prepare("SELECT * FROM schedules WHERE region_id = ? ORDER BY day")
      .all(regionId) as Row[];
    return rows.map((r) => ({
      day: String(r.day),
      status: String(r.status) as DayStatus,
      groups: JSON.parse(String(r.groups_json)) as Record<string, Interval[]>,
      sourceUpdatedAt: strOrNull(r.source_updated_at) ?? undefined,
    }));
  }

  /** Replaces a region's stored days with `days` and drops anything older than `keepFrom`. */
  replaceSchedule(regionId: string, days: readonly DaySchedule[], keepFrom: DayKey, nowMs: number): void {
    transaction(this.db, () => {
      const upsert = this.db.prepare(
        `INSERT INTO schedules (region_id, day, status, groups_json, source_updated_at, stored_at) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(region_id, day) DO UPDATE SET status = excluded.status, groups_json = excluded.groups_json,
           source_updated_at = excluded.source_updated_at, stored_at = excluded.stored_at`,
      );
      for (const d of days) {
        upsert.run(regionId, d.day, d.status, JSON.stringify(d.groups), d.sourceUpdatedAt ?? null, nowMs);
      }
      this.db.prepare("DELETE FROM schedules WHERE region_id = ? AND day < ?").run(regionId, keepFrom);
    });
  }

  lastStoredAt(regionId: string): number | null {
    const r = this.db.prepare("SELECT MAX(stored_at) AS t FROM schedules WHERE region_id = ?").get(regionId) as Row;
    return numOrNull(r.t);
  }

  // ---- HTTP cache & robots ----------------------------------------------

  getHttpCache(url: string): HttpCacheEntry | undefined {
    const r = this.db.prepare("SELECT * FROM http_cache WHERE url = ?").get(url) as Row | undefined;
    if (!r) return undefined;
    return {
      url,
      etag: strOrNull(r.etag),
      lastModified: strOrNull(r.last_modified),
      body: strOrNull(r.body),
      fetchedAt: numOrNull(r.fetched_at),
      freshUntil: num(r.fresh_until),
      failures: num(r.failures),
      nextAttemptAt: num(r.next_attempt_at),
    };
  }

  putHttpCache(e: HttpCacheEntry): void {
    this.db
      .prepare(
        `INSERT INTO http_cache (url, etag, last_modified, body, fetched_at, fresh_until, failures, next_attempt_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(url) DO UPDATE SET etag = excluded.etag, last_modified = excluded.last_modified, body = excluded.body,
           fetched_at = excluded.fetched_at, fresh_until = excluded.fresh_until, failures = excluded.failures,
           next_attempt_at = excluded.next_attempt_at`,
      )
      .run(e.url, e.etag, e.lastModified, e.body, e.fetchedAt, e.freshUntil, e.failures, e.nextAttemptAt);
  }

  getRobots(origin: string): { rulesJson: string; fetchedAt: number } | undefined {
    const r = this.db.prepare("SELECT * FROM robots_cache WHERE origin = ?").get(origin) as Row | undefined;
    return r && { rulesJson: String(r.rules_json), fetchedAt: num(r.fetched_at) };
  }

  putRobots(origin: string, rulesJson: string, nowMs: number): void {
    this.db
      .prepare(
        `INSERT INTO robots_cache (origin, rules_json, fetched_at) VALUES (?, ?, ?)
         ON CONFLICT(origin) DO UPDATE SET rules_json = excluded.rules_json, fetched_at = excluded.fetched_at`,
      )
      .run(origin, rulesJson, nowMs);
  }

  // ---- source health -----------------------------------------------------

  getHealth(providerId: string): SourceHealth {
    const r = this.db.prepare("SELECT * FROM source_health WHERE provider_id = ?").get(providerId) as Row | undefined;
    if (!r) {
      return {
        providerId,
        lastOkAt: null,
        lastAttemptAt: null,
        consecutiveFailures: 0,
        lastError: null,
        alerting: false,
        lastAlertAt: null,
        acceptedHash: null,
      };
    }
    return {
      providerId,
      lastOkAt: numOrNull(r.last_ok_at),
      lastAttemptAt: numOrNull(r.last_attempt_at),
      consecutiveFailures: num(r.consecutive_failures),
      lastError: strOrNull(r.last_error),
      alerting: num(r.alerting) === 1,
      lastAlertAt: numOrNull(r.last_alert_at),
      acceptedHash: strOrNull(r.accepted_hash),
    };
  }

  putHealth(h: SourceHealth): void {
    this.db
      .prepare(
        `INSERT INTO source_health (provider_id, last_ok_at, last_attempt_at, consecutive_failures, last_error, alerting, last_alert_at, accepted_hash)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(provider_id) DO UPDATE SET last_ok_at = excluded.last_ok_at, last_attempt_at = excluded.last_attempt_at,
           consecutive_failures = excluded.consecutive_failures, last_error = excluded.last_error,
           alerting = excluded.alerting, last_alert_at = excluded.last_alert_at, accepted_hash = excluded.accepted_hash`,
      )
      .run(
        h.providerId,
        h.lastOkAt,
        h.lastAttemptAt,
        h.consecutiveFailures,
        h.lastError,
        h.alerting ? 1 : 0,
        h.lastAlertAt,
        h.acceptedHash,
      );
  }

  // ---- jobs --------------------------------------------------------------

  /**
   * Inserts a job, or revives it if it was cancelled by an earlier re-plan.
   * Jobs that already ran (done/skipped/failed) are left alone, which is what
   * makes re-planning idempotent: the same key is never delivered twice.
   */
  upsertJob(job: NewJob, nowMs: number): void {
    this.db
      .prepare(
        `INSERT INTO jobs (key, kind, user_id, sub_id, run_at, expires_at, payload, status, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?)
         ON CONFLICT(key) DO UPDATE SET
           -- keep a retry backoff set by the dispatcher instead of resetting it to "now"
           run_at = CASE WHEN jobs.status = 'pending' AND jobs.attempts > 0 THEN MAX(jobs.run_at, excluded.run_at)
                         ELSE excluded.run_at END,
           expires_at = excluded.expires_at,
           payload = excluded.payload, status = 'pending', updated_at = excluded.updated_at
         WHERE jobs.status IN ('pending', 'cancelled')`,
      )
      .run(job.key, job.kind, job.userId, job.subId, job.runAt, job.expiresAt, job.payload, nowMs);
  }

  pendingJobKeysForSub(subId: number, kind: string): string[] {
    return (
      this.db
        .prepare("SELECT key FROM jobs WHERE sub_id = ? AND kind = ? AND status = 'pending'")
        .all(subId, kind) as Row[]
    ).map((r) => String(r.key));
  }

  cancelJobs(keys: readonly string[], nowMs: number): void {
    const stmt = this.db.prepare("UPDATE jobs SET status = 'cancelled', updated_at = ? WHERE key = ? AND status = 'pending'");
    for (const k of keys) stmt.run(nowMs, k);
  }

  cancelUserJobs(userId: number, nowMs: number): void {
    this.db
      .prepare("UPDATE jobs SET status = 'cancelled', updated_at = ? WHERE user_id = ? AND status = 'pending'")
      .run(nowMs, userId);
  }

  dueJobs(nowMs: number, limit: number): Job[] {
    return (
      this.db
        .prepare("SELECT * FROM jobs WHERE status = 'pending' AND run_at <= ? ORDER BY run_at, id LIMIT ?")
        .all(nowMs, limit) as Row[]
    ).map(toJob);
  }

  getJob(key: string): Job | undefined {
    const r = this.db.prepare("SELECT * FROM jobs WHERE key = ?").get(key) as Row | undefined;
    return r && toJob(r);
  }

  finishJob(id: number, status: JobStatus, nowMs: number, error?: string): void {
    this.db
      .prepare("UPDATE jobs SET status = ?, last_error = ?, attempts = attempts + 1, updated_at = ? WHERE id = ?")
      .run(status, error ?? null, nowMs, id);
  }

  retryJob(id: number, runAt: number, nowMs: number, error: string): void {
    this.db
      .prepare("UPDATE jobs SET run_at = ?, attempts = attempts + 1, last_error = ?, updated_at = ? WHERE id = ?")
      .run(runAt, error, nowMs, id);
  }

  countJobs(status: JobStatus): number {
    return num((this.db.prepare("SELECT COUNT(*) AS n FROM jobs WHERE status = ?").get(status) as Row).n);
  }

  /** Housekeeping: finished jobs older than `beforeMs` are not needed for idempotency any more. */
  pruneJobs(beforeMs: number): void {
    this.db.prepare("DELETE FROM jobs WHERE status != 'pending' AND updated_at < ? AND run_at < ?").run(beforeMs, beforeMs);
  }

  // ---- photo cache (Telegram file_id per rendered image) -----------------

  getPhoto(key: string): string | undefined {
    const r = this.db.prepare("SELECT file_id FROM photo_cache WHERE key = ?").get(key) as Row | undefined;
    return r ? String(r.file_id) : undefined;
  }

  putPhoto(key: string, fileId: string, nowMs: number): void {
    this.db
      .prepare("INSERT OR REPLACE INTO photo_cache (key, file_id, created_at) VALUES (?, ?, ?)")
      .run(key, fileId, nowMs);
  }
}
