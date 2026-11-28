import { autoRetry } from "@grammyjs/auto-retry";
import { configureBotProfile, createBot } from "./bot/app.ts";
import { LogSender, TelegramSender } from "./bot/telegramSender.ts";
import { loadConfig, PRODUCT_TOKEN } from "./config.ts";
import { openDb } from "./db/db.ts";
import { Repo } from "./db/repo.ts";
import { PoliteFetcher } from "./fetch/politeFetcher.ts";
import { FixtureFetcher, rebaseFixtureDays } from "./fixtureMode.ts";
import { HealthMonitor } from "./health/monitor.ts";
import { createLogger } from "./logger.ts";
import { Dispatcher } from "./notify/dispatcher.ts";
import { SendThrottle } from "./notify/throttle.ts";
import { pollProvider, type Fetcher } from "./poller.ts";
import { PROVIDERS } from "./providers/registry.ts";
import { NotificationPlanner } from "./scheduler/service.ts";

try {
  process.loadEnvFile();
} catch {
  // no .env file: rely on the real environment
}

const config = loadConfig(process.env, process.argv);
const logger = createLogger(config.LOG_LEVEL);
const db = openDb(config.DATABASE_PATH);
const repo = new Repo(db);
const now = (): number => Date.now();

const planner = new NotificationPlanner(repo, now);
const adminId = config.ADMIN_CHAT_ID;
if (adminId) repo.ensureUser(adminId, "uk", now());
const health = new HealthMonitor(repo, (text) => {
  logger.warn(`[admin alert] ${text.replace(/<[^>]+>/g, "")}`);
  if (adminId) planner.enqueueAdmin(adminId, text);
}, logger, now);

const fetcher: Fetcher = config.fixtures
  ? new FixtureFetcher()
  : new PoliteFetcher(repo, { userAgent: config.userAgent, productToken: PRODUCT_TOKEN, logger });

const bot = config.DRY_RUN ? null : createBot(config.BOT_TOKEN ?? "", { repo, planner, health, logger, adminChatId: adminId, siteUrl: config.SVITLO_SITE_URL, now });
if (bot) bot.api.config.use(autoRetry({ maxRetryAttempts: 2, maxDelaySeconds: 30 }));
const sender = bot ? new TelegramSender(bot.api, repo) : new LogSender((line) => logger.info(line));
const dispatcher = new Dispatcher(repo, sender, new SendThrottle(), logger, now);

if (config.DRY_RUN && process.argv.includes("--demo-user")) {
  // A local user subscribed to one group per region, so DRY_RUN shows real planned reminders.
  const demo = repo.ensureUser(1, "uk", now());
  repo.addSubscription(demo.id, "kyiv", "1.1", "Дім (демо)", now());
  repo.addSubscription(demo.id, "lviv", "4.2", "Офіс (демо)", now());
  repo.addSubscription(demo.id, "khmelnytskyi", "1.1", "Батьки (демо)", now());
  repo.addSubscription(demo.id, "cherkasy", "3.2", "Сміла (демо)", now());
  logger.info("demo user 1 subscribed to kyiv/1.1, lviv/4.2, khmelnytskyi/1.1, cherkasy/3.2");
}

const timers: NodeJS.Timeout[] = [];
let stopping = false;

function loop(name: string, everyMs: number, fn: () => unknown, firstDelayMs = 0): void {
  const run = async (): Promise<void> => {
    if (stopping) return;
    try {
      await fn();
    } catch (e) {
      logger.error(`${name} failed`, e);
    }
    if (!stopping) timers.push(setTimeout(() => void run(), everyMs));
  };
  timers.push(setTimeout(() => void run(), firstDelayMs));
}

PROVIDERS.forEach((provider, i) => {
  const minutes = Math.max(config.POLL_INTERVAL_MINUTES, provider.minPollMinutes);
  // Small jitter so we never hit every source at the same second of the minute.
  const every = minutes * 60_000 + Math.floor(Math.random() * 30_000);
  loop(`poll:${provider.id}`, every, async () => {
    const r = await pollProvider(provider, {
      repo,
      fetcher,
      health,
      planner,
      logger,
      now,
      ...(config.fixtures ? { transformDays: rebaseFixtureDays } : {}),
    });
    if (!r.skipped || r.error) {
      logger.info(
        `poll ${provider.id}: ${r.error ? `ERROR ${r.error}` : `updated [${r.updatedRegions.join(", ")}], ${r.changes} changes, ${r.notificationsQueued} queued`}`,
      );
    }
  }, i * 3_000);
});

loop("dispatch", 5_000, () => dispatcher.tick(), 2_000);
loop("housekeeping", 60 * 60_000, () => {
  planner.syncAll();
  health.checkStaleness(PROVIDERS.map((p) => p.id));
  repo.pruneJobs(now() - 7 * 24 * 60 * 60_000);
}, 10_000);

planner.syncAll();
logger.info(
  `svitlo-bot started (${config.fixtures ? "fixtures" : "live sources"}, ${config.DRY_RUN ? "dry run" : "telegram"}), ` +
    `${repo.countJobs("pending")} pending jobs restored from ${config.DATABASE_PATH}`,
);

if (bot) {
  configureBotProfile(bot, config.SVITLO_SITE_URL).catch((e: unknown) => logger.warn("could not set bot profile", e));
  void bot.start({
    allowed_updates: ["message", "callback_query", "inline_query", "my_chat_member"],
    onStart: (me) => logger.info(`telegram: polling as @${me.username}`),
  });
}

async function shutdown(signal: string): Promise<void> {
  if (stopping) return;
  stopping = true;
  logger.info(`${signal}: shutting down`);
  timers.forEach(clearTimeout);
  if (bot) await bot.stop();
  db.close();
  process.exit(0);
}
process.once("SIGINT", () => void shutdown("SIGINT"));
process.once("SIGTERM", () => void shutdown("SIGTERM"));
