# svitlo-bot

An **unofficial** Telegram bot that tracks scheduled power-outage schedules
(графіки погодинних відключень) in Ukraine and reminds subscribers before the
power goes off and before it comes back.

> Not affiliated with any energy company. The bot reads public schedule data,
> always names its source, and tells users to double-check with their operator.

TypeScript on Node 24 (native type stripping, no build step) · grammY ·
SQLite via `node:sqlite` · resvg for images · Vitest.

<p align="center"><img src="docs/example-schedule.png" width="540" alt="Rendered schedule image: queue 4.2, Lviv region"></p>

## Features

- **Onboarding**: pick a region/operator, your queue (e.g. `3.2`) and a label
  (home, office, parents...). Several addresses per user.
- **Reminders** N minutes before an outage (5–60, default 15) and before power
  returns (default 10), configurable per user. Outages spanning midnight are
  merged, so you don't get a "power is back at 00:00" message in the middle of
  one outage.
- **"Schedule changed" / "tomorrow published" messages**, only when *your*
  queue's schedule really changed (edits to hours that already passed are ignored).
- **Quiet hours**: notifications still arrive, just silently.
- **Possible outages** (when a source marks them) shown separately and can be
  muted.
- **Today / tomorrow schedule** as a clean image (SVG → PNG) plus text.
- **Inline mode**: type `@your_bot` in any chat to share your schedule, or
  `@your_bot львів 3.1` for any queue.
- Ukrainian UI with English toggle (`/settings`). Correct **Europe/Kyiv** time,
  including DST transition days.

Commands: `/start /today /tomorrow /my /add /settings /sources /about /help /stop`, admin: `/health`.

## Data sources

Researched on 2026-11-27/28. Only public, unauthenticated endpoints that the
operators' own websites use are polled.

| Provider adapter | Regions | What is published | Format |
|---|---|---|---|
| `yasno`: [YASNO](https://yasno.ua/) (supplier for Kyiv) | Kyiv city (DTEK Kyiv Grids, 60 groups) | Today + tomorrow per group, minute-precise slots, status (`ScheduleApplies`, `WaitingForSchedule`, `NoOutages`, `EmergencyShutdowns`) | JSON API, `ETag` + `Cache-Control: max-age=300` |
| `loe`: [Lvivoblenergo](https://poweron.loe.lviv.ua/) | Lviv region, 6×2 sub-queues | "Today" / "Tomorrow" text: `Група 1.1. Електроенергії немає з 08:00 до 10:30.` | JSON-LD API carrying an HTML fragment, `ETag` |
| `khmelnytskyi`: [Khmelnytskyioblenergo](https://hoe.com.ua/page/pogodinni-vidkljuchennja) | Khmelnytskyi region, 6×2 sub-queues | A feed of announcements: full schedules (`Підчерга 1.1 – 12:00-16:00; 19:00-22:00.`), revisions, and "Додаткові години" added on top | Server-rendered HTML, no validators |
| `cherkasy`: [Cherkasyoblenergo](https://www.cherkasyoblenergo.com/media?category=news) | Cherkasy region incl. Smila (one oblast-wide schedule), 6×2 sub-queues | A news post per day ("ГПВ на 28 листопада") plus "Оновлено" posts that list outages from their publish time on | Public JSON API behind the site: news list → post (two-step discovery) |

Looked at but **not** used:

- **DTEK websites** (`dtek-kem`, `dtek-krem`, `dtek-oem`, ...) sit behind
  Incapsula bot protection. Getting around it would mean defeating bot
  detection, so I didn't. Kyiv city is covered through YASNO, which is
  part of the same group.
- Ivano-Frankivsk (`be-svitlo.oe.if.ua`), Ternopil and Zhytomyr answer 403 or a
  Cloudflare challenge to non-browser clients. Same reasoning.
- Ukrenergo publishes national-level restrictions, not per-queue schedules.

### Polite fetching

`src/fetch/politeFetcher.ts`:

- **robots.txt** per origin following RFC 9309 (product token `svitlo-bot`,
  longest-match Allow/Disallow, `*` and `$`). A 4xx means no restrictions and a
  5xx or network error means "disallow everything" until it can be read again.
  A `200 text/html` answer (soft-404 pages, bot-protection interstitials, which
  as some operators return) is not a robots file and is treated like 404.
- Descriptive **User-Agent** with a contact URL: `svitlo-bot/0.1.0 (+https://github.com/vovaddk/svitlo-bot; unofficial outage notifier)`.
- **Conditional requests** (`If-None-Match` / `If-Modified-Since`). A 304
  reuses the cached body, nothing is re-parsed.
- **Cache-Control `max-age`** is honoured: no request at all while fresh.
- **Spacing**: at least 2 s between requests to one host; default poll every
  5 min (Khmelnytskyi and Cherkasy 10 min) plus jitter; minimum 3 min.
- Cherkasy: one small list request per cycle; only the schedule posts for the
  latest announced day and the day before are fetched.
- **Backoff**: 2, 4, 8 ... 60 min after errors; `Retry-After` wins if longer.
- LOE: the two small menu items (~3 KB) are fetched instead of the 2 MB menu
  listing that embeds the whole image archive.
- All of this state is in SQLite, so politeness survives restarts.

## Architecture

```
            ┌───────────── every 5–10 min per provider ──────────────┐
            │                                                       │
  PoliteFetcher ──► ProviderAdapter.parse ──► checkPlausibility ──► diffSchedules
 (robots, ETag,      (pure, fixture-tested)    (layout-change        (per group/day,
  backoff, cache)                               tripwires)            ignores the past)
                                                    │                    │
                                              HealthMonitor        schedules table
                                           (admin alerts, stale)          │
                                                                          ▼
   grammY bot ◄── user settings ──► NotificationPlanner ──► jobs table (SQLite)
  (/today, inline,                   buildBlocks → planEvents     │  idempotency keys
   onboarding)                                                    ▼
                                         Dispatcher ──► SendThrottle ──► Telegram
                                     (due jobs, expiry,   (25 msg/s, 1.1 s/chat,
                                      retries, quiet)       pause on 429)
```

- **Normalized model** (`src/domain/model.ts`): region → day → group (`"3.2"`
  or `"7"`) → intervals `{start, end, kind: "definite" | "possible"}` in Kyiv
  wall-clock minutes (`0..1440`), plus a day status (`schedule`, `no_outages`,
  `waiting`, `emergency`).
- **Adapters** (`src/providers/*`) are pure functions from response body to
  normalized days. They validate shape (zod / explicit checks) and throw on
  anything unfamiliar, so a redesign shows up as a failing test and an admin
  alert. Subscribers never see garbage.
- **Plausibility checks** reject data that parses but looks wrong: dates far
  from today, the number of groups collapsing, overlapping or out-of-range
  intervals. The previous schedule stays in place.
- **Change detection** (`src/domain/diff.ts`) compares per group and day. A
  source dropping a day or flipping it back to "waiting" never erases what we
  know. LOE's "Today" item only shows one date at a time, so today's data must survive
  the switch to tomorrow.
- **Time** (`src/time/kyiv.ts`) is the only place converting wall-clock minutes
  to instants: `24:00` is the next midnight, times in the spring-forward gap map
  to 04:00, and ambiguous fall-back times take the earlier (summer-time)
  occurrence.
- **Persistent scheduling**: reminders are rows in `jobs` with an idempotency
  key `ev:<sub>:<on|off>:<instant>:<lead>`. Re-planning (after a schedule change,
  a settings change, or hourly) upserts the desired set and cancels the rest.
  Delivered jobs are never revived. After a restart the dispatcher just picks up
  due rows; reminders whose moment passed while the bot was down are skipped,
  not sent late. Delivery is at-least-once: a crash between Telegram accepting
  a message and the row update could duplicate that one message.
- **Broadcast throttling**: one FIFO limiter at 25 msg/s overall and 1.1 s per
  chat, a global pause on `429 retry_after`, and `@grammyjs/auto-retry` for API
  calls. Users who blocked the bot are deactivated and their jobs cancelled.
- **Health monitoring**: parse or plausibility errors alert the admin at once,
  network errors after 3 in a row, staleness after 3 h without valid data, and
  recovery is announced. Alerts go through the same job queue (`ADMIN_CHAT_ID`).
- **Images**: hand-written SVG (24-hour timeline, hatched "possible" blocks,
  "now" marker) rendered with resvg and the bundled DejaVu Sans, so output is
  identical on Windows and on slim Linux images without fonts. Telegram
  `file_id`s are cached per content hash, so repeat requests and inline sharing
  don't re-upload.

## Running it

Requirements: Node.js ≥ 24.

```bash
npm install
cp .env.example .env        # put BOT_TOKEN (from @BotFather) and ADMIN_CHAT_ID there
npm start                   # live sources + Telegram
```

Without a Telegram token:

```bash
# Recorded fixtures (dates shifted to today), notifications printed to the console,
# plus a demo user subscribed to Kyiv 1.1, Lviv 4.2, Khmelnytskyi 1.1 and Cherkasy 3.2:
DRY_RUN=1 node src/index.ts --fixtures --demo-user

# Live sources, no Telegram:
DRY_RUN=1 npm start

# Fetch every live source once and print what the parsers see:
npm run check:live

# Render sample images from fixtures into ./out:
npm run render:demo
```

| Variable | Default | Meaning |
|---|---|---|
| `BOT_TOKEN` | — | Bot token from @BotFather (required unless `DRY_RUN=1`) |
| `ADMIN_CHAT_ID` | — | Your Telegram user id: gets health alerts, may use `/health` |
| `DATABASE_PATH` | `./data/svitlo-bot.db` | SQLite file |
| `POLL_INTERVAL_MINUTES` | `5` | Poll period per source (min 3; adapters may require more) |
| `SVITLO_SITE_URL` | — | Optional link in the bot's about text and `/about` |
| `CONTACT_URL` | repo URL | Included in the User-Agent |
| `DRY_RUN` | `0` | `1` = no Telegram, messages are logged |
| `LOG_LEVEL` | `info` | `debug` / `info` / `warn` / `error` |

Enable inline mode for the bot in @BotFather (`/setinline`) to use sharing.

## Development

```bash
npm run verify     # typecheck + lint + tests (what CI runs, plus a fixture smoke run)
npm test
npm run fixtures:refresh   # record today's live responses as new fixtures
```

Tests (Vitest, 125 cases) cover: every adapter against recorded real
responses plus mutated "layout changed" variants; diffing; plausibility;
DST gap/overlap and midnight edge cases; reminder planning; idempotent
re-planning; persistence across a simulated restart; dispatcher retries, 429
handling, blocked users and quiet hours; robots.txt and HTTP caching/backoff;
an end-to-end poll cycle; image and text rendering; and the grammY handlers
driven with synthetic updates against an intercepted Bot API. `test/regressions.test.ts` pins the fixes from an independent review.

TypeScript is pinned to 6.0.x because `typescript-eslint` does not support
TypeScript 7 yet.

## Limits

- Coverage is 4 areas: Kyiv city, Lviv region, Khmelnytskyi region and
  Cherkasy region (Smila included). Other oblenergos either block automated clients or
  publish only images. A new adapter is about 100 lines plus fixtures.
- Schedules change often and at short notice; the bot is only as fresh as the
  source (≈5–10 min polling). Emergency shutdowns (ГАВ) override schedules.
  The bot reports the "emergency" status when YASNO publishes it, but can't
  predict them.
- Cherkasy "Оновлено" posts are read as "from the publish time on", because
  that is how the recorded posts behave (earlier hours are no longer listed).
  If the operator changes that convention the merged result could be off; the
  fixtures and tests pin the current behaviour.
- Kyiv group numbering follows YASNO's current scheme (`1.1`–`60.1`), which
  differs from the classic 6×2 queues.
- Inline sharing sends the picture only after it was rendered once (via
  `/today` or `/tomorrow`), because Telegram needs an uploaded `file_id`;
  otherwise it shares the text version.
- DST tests use the 2026 transitions in the system tz database. If Ukraine
  abolishes DST, future transition days simply become ordinary 24-hour days.
- Single process with SQLite: fine for thousands of users. Horizontal scaling
  would need a shared database and job locking.

## License

MIT. Data belongs to the respective operators; this project only links to and
summarizes their public schedules.
