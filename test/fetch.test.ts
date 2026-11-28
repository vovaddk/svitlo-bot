import { describe, expect, it } from "vitest";
import { openDb } from "../src/db/db.ts";
import { Repo } from "../src/db/repo.ts";
import { backoffMs, FetchError, PoliteFetcher, type FetchFn } from "../src/fetch/politeFetcher.ts";
import { isAllowed, parseRobots, rulesFromResponse } from "../src/fetch/robots.ts";
import { Clock } from "./helpers.ts";

describe("robots.txt", () => {
  const txt = `
User-agent: *
Disallow: /private/
Allow: /private/public-page
Disallow: /*.pdf$

User-agent: svitlo-bot
User-agent: other-bot
Disallow: /api/
`;

  it("uses the group matching our product token, falling back to *", () => {
    const ours = parseRobots(txt, "svitlo-bot");
    expect(isAllowed(ours, "/api/schedule")).toBe(false);
    expect(isAllowed(ours, "/private/x")).toBe(true); // our group does not mention /private/
    const generic = parseRobots(txt, "some-crawler");
    expect(isAllowed(generic, "/private/x")).toBe(false);
    expect(isAllowed(generic, "/private/public-page")).toBe(true); // longest match wins
    expect(isAllowed(generic, "/files/a.pdf")).toBe(false);
    expect(isAllowed(generic, "/files/a.pdf?x=1")).toBe(true); // `$` anchors the end
  });

  it("follows RFC 9309 for unavailable robots.txt", () => {
    expect(rulesFromResponse(404, "text/html", "", "svitlo-bot").mode).toBe("allow-all");
    expect(rulesFromResponse(503, null, "", "svitlo-bot").mode).toBe("disallow-all");
    expect(rulesFromResponse("network-error", null, "", "svitlo-bot").mode).toBe("disallow-all");
    // A bot-protection or soft-404 HTML page is not a robots file.
    expect(rulesFromResponse(200, "text/html; charset=UTF-8", "<html>", "svitlo-bot").mode).toBe("allow-all");
    expect(rulesFromResponse(200, "text/plain", "User-agent: *\nDisallow: /", "svitlo-bot").mode).toBe("rules");
  });
});

interface Call {
  url: string;
  headers: Record<string, string>;
}

function harness(responder: (url: string, call: number) => Response) {
  const clock = new Clock(Date.parse("2026-11-27T08:00:00Z"));
  const calls: Call[] = [];
  const fetchFn: FetchFn = (url, init) => {
    calls.push({ url, headers: init.headers as Record<string, string> });
    return Promise.resolve(responder(url, calls.filter((c) => c.url === url).length));
  };
  const repo = new Repo(openDb(":memory:"));
  const fetcher = new PoliteFetcher(repo, {
    userAgent: "svitlo-bot/test (+https://example.org)",
    productToken: "svitlo-bot",
    fetchFn,
    now: clock.now,
    sleep: (ms) => (clock.advance(ms), Promise.resolve()),
  });
  return { clock, calls, fetcher, repo };
}

const robotsOk = () => new Response("User-agent: *\nDisallow: /admin/\n", { headers: { "content-type": "text/plain" } });

describe("PoliteFetcher", () => {
  const URL_ = "https://example.org/api/schedule";

  it("sends a descriptive User-Agent and uses ETag / Last-Modified on the next request", async () => {
    const h = harness((url, n) => {
      if (url.endsWith("/robots.txt")) return robotsOk();
      if (n === 1) return new Response("v1", { headers: { etag: '"abc"', "last-modified": "Fri, 27 Nov 2026 07:00:00 GMT" } });
      return new Response(null, { status: 304 });
    });
    expect(await h.fetcher.fetch(URL_, "application/json")).toEqual({ kind: "fresh", body: "v1" });
    expect(await h.fetcher.fetch(URL_, "application/json")).toEqual({ kind: "not-modified", body: "v1" });
    const second = h.calls.filter((c) => c.url === URL_)[1]!;
    expect(second.headers["If-None-Match"]).toBe('"abc"');
    expect(second.headers["If-Modified-Since"]).toBe("Fri, 27 Nov 2026 07:00:00 GMT");
    expect(second.headers["User-Agent"]).toMatch(/^svitlo-bot\//);
    // robots.txt fetched once and cached.
    expect(h.calls.filter((c) => c.url.endsWith("/robots.txt"))).toHaveLength(1);
  });

  it("does not hit the server while Cache-Control max-age is fresh", async () => {
    const h = harness((url) => (url.endsWith("/robots.txt") ? robotsOk() : new Response("v1", { headers: { "cache-control": "max-age=300" } })));
    await h.fetcher.fetch(URL_, "*/*");
    h.clock.advance(120_000);
    expect((await h.fetcher.fetch(URL_, "*/*")).kind).toBe("cached");
    h.clock.advance(200_000);
    expect((await h.fetcher.fetch(URL_, "*/*")).kind).toBe("fresh");
    expect(h.calls.filter((c) => c.url === URL_)).toHaveLength(2);
  });

  it("backs off exponentially after errors and honours Retry-After", async () => {
    const h = harness((url, n) => {
      if (url.endsWith("/robots.txt")) return robotsOk();
      if (n === 1) return new Response("down", { status: 503 });
      if (n === 2) return new Response("slow down", { status: 429, headers: { "retry-after": "900" } });
      return new Response("ok");
    });
    await expect(h.fetcher.fetch(URL_, "*/*")).rejects.toThrow(FetchError);
    expect((await h.fetcher.fetch(URL_, "*/*")).kind).toBe("backoff");
    h.clock.advance(backoffMs(1));
    await expect(h.fetcher.fetch(URL_, "*/*")).rejects.toThrow(/HTTP 429/);
    h.clock.advance(backoffMs(2)); // 4 min < Retry-After 15 min
    expect((await h.fetcher.fetch(URL_, "*/*")).kind).toBe("backoff");
    h.clock.advance(900_000);
    expect((await h.fetcher.fetch(URL_, "*/*")).kind).toBe("fresh");
    expect(h.repo.getHttpCache(URL_)!.failures).toBe(0);
  });

  it("refuses URLs disallowed by robots.txt", async () => {
    const h = harness((url) =>
      url.endsWith("/robots.txt")
        ? new Response("User-agent: svitlo-bot\nDisallow: /api/\n", { headers: { "content-type": "text/plain" } })
        : new Response("should not be fetched"),
    );
    await expect(h.fetcher.fetch(URL_, "*/*")).rejects.toThrow(/robots\.txt/);
    expect(h.calls.some((c) => c.url === URL_)).toBe(false);
  });

  it("spaces consecutive requests to the same host", async () => {
    const h = harness((url) => (url.endsWith("/robots.txt") ? robotsOk() : new Response("x")));
    const start = h.clock.ms;
    await h.fetcher.fetch("https://example.org/a", "*/*");
    await h.fetcher.fetch("https://example.org/b", "*/*");
    // robots + a + b = 3 requests, at least 2 s apart.
    expect(h.clock.ms - start).toBeGreaterThanOrEqual(4000);
  });

  it("caps backoff at one hour", () => {
    expect(backoffMs(1)).toBe(120_000);
    expect(backoffMs(20)).toBe(3_600_000);
  });
});
