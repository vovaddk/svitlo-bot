import type { Job, Repo } from "../db/repo.ts";
import type { Logger } from "../logger.ts";
import { minuteOfDay } from "../time/kyiv.ts";
import { changeMessage, eventMessage, inQuietHours, type AdminPayload, type ChangePayload, type EventPayload } from "./messages.ts";
import type { SendThrottle } from "./throttle.ts";

export interface OutgoingMessage {
  chatId: number;
  html: string;
  silent: boolean;
  /** Adds "today / tomorrow" quick buttons under schedule notifications. */
  withScheduleButtons: boolean;
}

/** Transport abstraction so the dispatcher can be tested without Telegram. */
export interface Sender {
  send(msg: OutgoingMessage): Promise<void>;
}

/** Errors a Sender may throw to tell the dispatcher what happened. */
export class SendError extends Error {
  override name = "SendError";
  /** The user blocked the bot or the chat is gone: stop messaging them. */
  readonly permanent: boolean;
  /** Telegram asked us to slow down (HTTP 429). */
  readonly retryAfterSec: number | undefined;
  constructor(message: string, opts: { permanent?: boolean; retryAfterSec?: number } = {}) {
    super(message);
    this.permanent = opts.permanent ?? false;
    this.retryAfterSec = opts.retryAfterSec;
  }
}

const MAX_ATTEMPTS = 5;

/**
 * Delivers due jobs from the persistent `jobs` table. Because jobs live in
 * SQLite and are only marked done after a successful send, nothing is lost on
 * restart; the trade-off is at-least-once delivery if the process dies between
 * Telegram accepting a message and the row being updated.
 */
export class Dispatcher {
  private running = false;
  private readonly repo: Repo;
  private readonly sender: Sender;
  private readonly throttle: SendThrottle;
  private readonly logger: Logger;
  private readonly now: () => number;

  constructor(repo: Repo, sender: Sender, throttle: SendThrottle, logger: Logger, now: () => number = () => Date.now()) {
    this.repo = repo;
    this.sender = sender;
    this.throttle = throttle;
    this.logger = logger;
    this.now = now;
  }

  /** Processes everything that is due. Overlapping calls are ignored. */
  async tick(batchSize = 500): Promise<number> {
    if (this.running) return 0;
    this.running = true;
    let processed = 0;
    try {
      for (;;) {
        const jobs = this.repo.dueJobs(this.now(), batchSize);
        if (jobs.length === 0) break;
        for (const job of jobs) {
          await this.process(job);
          processed++;
        }
        if (jobs.length < batchSize) break;
      }
    } finally {
      this.running = false;
    }
    return processed;
  }

  private async process(job: Job): Promise<void> {
    const now = this.now();
    if (now > job.expiresAt) {
      this.repo.finishJob(job.id, "skipped", now, "expired before delivery");
      return;
    }
    const user = this.repo.getUser(job.userId);
    if (!user?.active) {
      this.repo.finishJob(job.id, "cancelled", now, "user inactive");
      return;
    }
    const silent = inQuietHours(minuteOfDay(now), user.quietStart, user.quietEnd);

    let html: string;
    let withScheduleButtons = true;
    try {
      if (job.kind === "event") {
        html = eventMessage(JSON.parse(job.payload) as EventPayload, user.lang, now);
      } else if (job.kind === "change") {
        html = changeMessage(JSON.parse(job.payload) as ChangePayload, user.lang);
      } else if (job.kind === "admin") {
        html = (JSON.parse(job.payload) as AdminPayload).text;
        withScheduleButtons = false;
      } else {
        this.repo.finishJob(job.id, "failed", now, `unknown job kind ${job.kind}`);
        return;
      }
    } catch (e) {
      this.repo.finishJob(job.id, "failed", now, `bad payload: ${(e as Error).message}`);
      return;
    }

    try {
      await this.throttle.acquire(job.userId);
      await this.sender.send({ chatId: job.userId, html, silent, withScheduleButtons });
      this.repo.finishJob(job.id, "done", this.now());
    } catch (e) {
      const at = this.now();
      if (e instanceof SendError && e.permanent) {
        this.logger.info(`user ${job.userId} is unreachable, deactivating: ${e.message}`);
        this.repo.updateUser(job.userId, { active: false });
        this.repo.cancelUserJobs(job.userId, at);
        this.repo.finishJob(job.id, "failed", at, e.message);
        return;
      }
      if (e instanceof SendError && e.retryAfterSec) this.throttle.pause(e.retryAfterSec);
      const message = (e as Error).message;
      if (job.attempts + 1 >= MAX_ATTEMPTS) {
        this.logger.warn(`job ${job.key} failed permanently: ${message}`);
        this.repo.finishJob(job.id, "failed", at, message);
      } else {
        const delay = Math.max((e instanceof SendError ? (e.retryAfterSec ?? 0) : 0) * 1000, 15_000 * 2 ** job.attempts);
        this.repo.retryJob(job.id, at + delay, at, message);
      }
    }
  }
}
