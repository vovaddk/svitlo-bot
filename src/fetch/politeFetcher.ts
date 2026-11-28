import type { HttpCacheEntry, Repo } from "../db/repo.ts";
import type { Logger } from "../logger.ts";
import { isAllowed, rulesFromResponse, type RobotsRules } from "./robots.ts";

export type FetchFn = (url: string, init: RequestInit) => Promise<Response>;

export interface FetcherOptions {
  userAgent: string;
  /** Token matched against robots.txt `User-agent` lines. */
  productToken: string;
  fetchFn?: FetchFn;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  timeoutMs?: number;
  /** Minimum spacing between two requests to the same host. */
  hostSpacingMs?: number;
  robotsTtlMs?: number;
  logger?: Logger;
}

export type FetchOutcome =
  /** New content downloaded. */
  | { kind: "fresh"; body: string }
  /** Server answered 304; `body` is our cached copy. */
  | { kind: "not-modified"; body: string }
  /** Skipped the request: cached copy is still fresh per Cache-Control. */
  | { kind: "cached"; body: string }
  /** Skipped the request: we are backing off after failures. */
  | { kind: "backoff"; retryAt: number };

export class FetchError extends Error {
  override name = "FetchError";
  readonly status: number | null;
  constructor(message: string, status: number | null = null) {
    super(message);
    this.status = status;
  }
}

const MAX_FRESH_MS = 60 * 60_000;
const MAX_BACKOFF_MS = 60 * 60_000;

/**
 * HTTP client that behaves like a good citizen towards small utility websites:
 * honours robots.txt, sends a descriptive User-Agent, uses conditional requests
 * (ETag / If-Modified-Since), respects Cache-Control max-age, spaces requests
 * to the same host and backs off exponentially (and per Retry-After) on errors.
 * All state lives in SQLite, so politeness survives restarts too.
 */
export class PoliteFetcher {
  private readonly repo: Repo;
  private readonly opts: Required<Omit<FetcherOptions, "logger">> & { logger: Logger | undefined };
  private readonly lastHostRequest = new Map<string, number>();

  constructor(repo: Repo, options: FetcherOptions) {
    this.repo = repo;
    this.opts = {
      fetchFn: (url, init) => fetch(url, init),
      now: () => Date.now(),
      sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
      timeoutMs: 20_000,
      hostSpacingMs: 2_000,
      robotsTtlMs: 24 * 60 * 60_000,
      ...options,
      logger: options.logger,
    };
  }

  async fetch(url: string, accept: string): Promise<FetchOutcome> {
    const now = this.opts.now();
    const cached = this.repo.getHttpCache(url);
    if (cached && cached.nextAttemptAt > now) return { kind: "backoff", retryAt: cached.nextAttemptAt };
    const cachedBody = cached?.body ?? null;
    if (cachedBody !== null && cached && cached.freshUntil > now) return { kind: "cached", body: cachedBody };

    const robots = await this.robotsFor(new URL(url));
    const u = new URL(url);
    if (!isAllowed(robots, u.pathname + u.search)) {
      throw new FetchError(`Disallowed by robots.txt: ${url}${robots.note ? ` (${robots.note})` : ""}`);
    }

    const headers: Record<string, string> = { "User-Agent": this.opts.userAgent, Accept: accept };
    if (cachedBody !== null && cached?.etag) headers["If-None-Match"] = cached.etag;
    if (cachedBody !== null && cached?.lastModified) headers["If-Modified-Since"] = cached.lastModified;

    let res: Response;
    try {
      res = await this.request(url, headers);
    } catch (e) {
      this.recordFailure(url, cached, null);
      throw new FetchError(`Network error for ${url}: ${(e as Error).message}`);
    }

    const at = this.opts.now();
    if (res.status === 304 && cached && cachedBody !== null) {
      await res.body?.cancel();
      this.repo.putHttpCache({ ...cached, fetchedAt: at, freshUntil: at + maxAgeMs(res), failures: 0, nextAttemptAt: 0 });
      return { kind: "not-modified", body: cachedBody };
    }
    if (res.ok) {
      const body = await res.text();
      this.repo.putHttpCache({
        url,
        etag: res.headers.get("etag"),
        lastModified: res.headers.get("last-modified"),
        body,
        fetchedAt: at,
        freshUntil: at + maxAgeMs(res),
        failures: 0,
        nextAttemptAt: 0,
      });
      return { kind: "fresh", body };
    }

    await res.body?.cancel();
    const retryAfter = retryAfterMs(res, at);
    this.recordFailure(url, cached, retryAfter);
    throw new FetchError(`HTTP ${res.status} for ${url}`, res.status);
  }

  private async request(url: string, headers: Record<string, string>): Promise<Response> {
    const host = new URL(url).host;
    const last = this.lastHostRequest.get(host);
    if (last !== undefined) {
      const wait = last + this.opts.hostSpacingMs - this.opts.now();
      if (wait > 0) await this.opts.sleep(wait);
    }
    this.lastHostRequest.set(host, this.opts.now());
    return this.opts.fetchFn(url, {
      headers,
      redirect: "follow",
      signal: AbortSignal.timeout(this.opts.timeoutMs),
    });
  }

  private recordFailure(url: string, cached: HttpCacheEntry | undefined, retryAfter: number | null): void {
    const now = this.opts.now();
    const failures = (cached?.failures ?? 0) + 1;
    const delay = Math.max(backoffMs(failures), retryAfter ?? 0);
    this.repo.putHttpCache({
      url,
      etag: cached?.etag ?? null,
      lastModified: cached?.lastModified ?? null,
      body: cached?.body ?? null,
      fetchedAt: cached?.fetchedAt ?? null,
      freshUntil: 0,
      failures,
      nextAttemptAt: now + delay,
    });
  }

  private async robotsFor(url: URL): Promise<RobotsRules> {
    const origin = url.origin;
    const now = this.opts.now();
    const stored = this.repo.getRobots(origin);
    if (stored && now - stored.fetchedAt < this.opts.robotsTtlMs) return JSON.parse(stored.rulesJson) as RobotsRules;

    let rules: RobotsRules;
    try {
      const res = await this.request(`${origin}/robots.txt`, { "User-Agent": this.opts.userAgent, Accept: "text/plain" });
      const body = await res.text();
      rules = rulesFromResponse(res.status, res.headers.get("content-type"), body, this.opts.productToken);
    } catch {
      rules = rulesFromResponse("network-error", null, "", this.opts.productToken);
    }
    if (rules.note) this.opts.logger?.info(`robots ${origin}: ${rules.note}`);
    // Re-check an unreachable robots.txt after an hour rather than a day.
    const fetchedAt = rules.mode === "disallow-all" ? now - this.opts.robotsTtlMs + 60 * 60_000 : now;
    this.repo.putRobots(origin, JSON.stringify(rules), fetchedAt);
    return rules;
  }
}

/** Exponential backoff: 2, 4, 8 ... minutes, capped at one hour. */
export function backoffMs(failures: number): number {
  return Math.min(MAX_BACKOFF_MS, 60_000 * 2 ** Math.max(0, failures));
}

export function maxAgeMs(res: Response): number {
  const cc = res.headers.get("cache-control") ?? "";
  if (/no-store|no-cache/i.test(cc)) return 0;
  const m = /max-age=(\d+)/i.exec(cc);
  return m ? Math.min(Number(m[1]) * 1000, MAX_FRESH_MS) : 0;
}

export function retryAfterMs(res: Response, nowMs: number): number | null {
  const v = res.headers.get("retry-after");
  if (!v) return null;
  if (/^\d+$/.test(v)) return Number(v) * 1000;
  const t = Date.parse(v);
  return Number.isNaN(t) ? null : Math.max(0, t - nowMs);
}
