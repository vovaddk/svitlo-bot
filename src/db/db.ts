import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

export type Db = DatabaseSync;

/**
 * Forward-only migrations tracked with `PRAGMA user_version`.
 * Never edit a shipped migration; append a new one instead.
 */
const MIGRATIONS: string[] = [
  `
  CREATE TABLE users (
    id              INTEGER PRIMARY KEY,           -- Telegram chat id (private chat = user id)
    lang            TEXT    NOT NULL DEFAULT 'uk',
    lead_off_min    INTEGER NOT NULL DEFAULT 15,   -- minutes before an outage; 0 = off
    lead_on_min     INTEGER NOT NULL DEFAULT 10,   -- minutes before power returns; 0 = off
    quiet_start     INTEGER,                       -- minute of day, NULL = no quiet hours
    quiet_end       INTEGER,
    notify_possible INTEGER NOT NULL DEFAULT 1,
    notify_changes  INTEGER NOT NULL DEFAULT 1,
    active          INTEGER NOT NULL DEFAULT 1,    -- 0 after the user blocked the bot
    created_at      INTEGER NOT NULL
  );

  CREATE TABLE subscriptions (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    region_id  TEXT    NOT NULL,
    group_id   TEXT    NOT NULL,
    label      TEXT    NOT NULL,
    created_at INTEGER NOT NULL,
    UNIQUE (user_id, region_id, group_id)
  );
  CREATE INDEX subscriptions_region ON subscriptions(region_id, group_id);

  CREATE TABLE schedules (
    region_id         TEXT    NOT NULL,
    day               TEXT    NOT NULL,
    status            TEXT    NOT NULL,
    groups_json       TEXT    NOT NULL,
    source_updated_at TEXT,
    stored_at         INTEGER NOT NULL,
    PRIMARY KEY (region_id, day)
  );

  CREATE TABLE http_cache (
    url             TEXT PRIMARY KEY,
    etag            TEXT,
    last_modified   TEXT,
    body            TEXT,
    fetched_at      INTEGER,
    fresh_until     INTEGER NOT NULL DEFAULT 0,   -- from Cache-Control max-age
    failures        INTEGER NOT NULL DEFAULT 0,
    next_attempt_at INTEGER NOT NULL DEFAULT 0    -- backoff gate
  );

  CREATE TABLE robots_cache (
    origin     TEXT PRIMARY KEY,
    rules_json TEXT NOT NULL,
    fetched_at INTEGER NOT NULL
  );

  CREATE TABLE source_health (
    provider_id          TEXT PRIMARY KEY,
    last_ok_at           INTEGER,
    last_attempt_at      INTEGER,
    consecutive_failures INTEGER NOT NULL DEFAULT 0,
    last_error           TEXT,
    accepted_hash        TEXT,                    -- hash of the response bodies last stored successfully
    alerting             INTEGER NOT NULL DEFAULT 0,
    last_alert_at        INTEGER
  );

  CREATE TABLE jobs (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    key        TEXT    NOT NULL UNIQUE,      -- idempotency key
    kind       TEXT    NOT NULL,             -- 'event' | 'change' | 'admin'
    user_id    INTEGER NOT NULL,
    sub_id     INTEGER,
    run_at     INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,             -- skip instead of sending after this
    payload    TEXT    NOT NULL,
    status     TEXT    NOT NULL DEFAULT 'pending', -- pending|done|cancelled|skipped|failed
    attempts   INTEGER NOT NULL DEFAULT 0,
    last_error TEXT,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX jobs_due ON jobs(status, run_at);
  CREATE INDEX jobs_sub ON jobs(sub_id, status);

  CREATE TABLE photo_cache (
    key        TEXT PRIMARY KEY,
    file_id    TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
  `,
];

export function openDb(path: string): Db {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
  migrate(db);
  return db;
}

export function migrate(db: Db): void {
  const row = db.prepare("PRAGMA user_version").get() as { user_version: number };
  for (let v = row.user_version; v < MIGRATIONS.length; v++) {
    transaction(db, () => {
      db.exec(MIGRATIONS[v] ?? "");
      db.exec(`PRAGMA user_version = ${v + 1}`);
    });
  }
}

/** Runs `fn` in a transaction; nested calls join the outer transaction. */
export function transaction<T>(db: Db, fn: () => T): T {
  if (db.isTransaction) return fn();
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = fn();
    db.exec("COMMIT");
    return result;
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}
