/**
 * Rate limiter for outgoing Telegram messages.
 *
 * Telegram's documented limits for bots: roughly 30 messages per second
 * overall and about one message per second to the same chat. We stay below
 * both (25/s, 1.1 s per chat) and pause everything when Telegram replies 429.
 */
export interface ThrottleOptions {
  globalPerSecond?: number;
  perChatIntervalMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export class SendThrottle {
  private readonly globalGapMs: number;
  private readonly perChatMs: number;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private nextGlobalAt = 0;
  private pausedUntil = 0;
  private readonly nextChatAt = new Map<number, number>();
  private queue: Promise<void> = Promise.resolve();

  constructor(opts: ThrottleOptions = {}) {
    this.globalGapMs = 1000 / (opts.globalPerSecond ?? 25);
    this.perChatMs = opts.perChatIntervalMs ?? 1100;
    this.now = opts.now ?? (() => Date.now());
    this.sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  /** Resolves when a message to `chatId` may be sent. Calls are served in FIFO order. */
  acquire(chatId: number): Promise<void> {
    const turn = this.queue.then(async () => {
      // Re-check after sleeping: a 429 may have paused everything in the meantime.
      let at = this.earliest(chatId);
      while (at > this.now()) {
        await this.sleep(at - this.now());
        at = this.earliest(chatId);
      }
      const sentAt = Math.max(at, this.now());
      this.nextGlobalAt = sentAt + this.globalGapMs;
      this.nextChatAt.set(chatId, sentAt + this.perChatMs);
      if (this.nextChatAt.size > 10_000) this.compact(sentAt);
    });
    this.queue = turn.catch(() => undefined);
    return turn;
  }

  private earliest(chatId: number): number {
    return Math.max(this.nextGlobalAt, this.pausedUntil, this.nextChatAt.get(chatId) ?? 0);
  }

  /** Called on HTTP 429: stop all sending for `retryAfterSec`. */
  pause(retryAfterSec: number): void {
    this.pausedUntil = Math.max(this.pausedUntil, this.now() + retryAfterSec * 1000);
  }

  private compact(now: number): void {
    for (const [chat, at] of this.nextChatAt) if (at < now) this.nextChatAt.delete(chat);
  }
}
