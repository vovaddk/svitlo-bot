import { Bot, GrammyError, InlineKeyboard, InlineQueryResultBuilder, InputFile, type BotConfig, type Context } from "grammy";
import type { InlineQueryResult } from "grammy/types";
import type { Lang, Repo, User } from "../db/repo.ts";
import { compareGroupIds } from "../domain/model.ts";
import type { HealthMonitor } from "../health/monitor.ts";
import type { Logger } from "../logger.ts";
import { PROVIDERS, REGIONS, findRegion } from "../providers/registry.ts";
import type { NotificationPlanner } from "../scheduler/service.ts";
import { formatMinute } from "../time/kyiv.ts";
import { detectLang, escapeHtml, t } from "./i18n.ts";
import { buildScheduleView, type Which } from "./scheduleView.ts";

export interface BotDeps {
  repo: Repo;
  planner: NotificationPlanner;
  health: HealthMonitor;
  logger: Logger;
  adminChatId?: number | undefined;
  siteUrl?: string | undefined;
  now?: () => number;
  /** Pre-fetched bot info (tests pass it to avoid a getMe call). */
  botInfo?: BotConfig<Context>["botInfo"];
}

const LEAD_OFF_OPTIONS = [5, 10, 15, 30, 60, 0];
const LEAD_ON_OPTIONS = [0, 5, 10, 15, 30];
const QUIET_OPTIONS: readonly ([number, number] | null)[] = [null, [22 * 60, 7 * 60], [23 * 60, 7 * 60], [0, 7 * 60], [23 * 60, 8 * 60]];

export function createBot(token: string, deps: BotDeps): Bot {
  const bot = new Bot(token, deps.botInfo ? { botInfo: deps.botInfo } : {});
  const { repo, planner, health, logger } = deps;
  const now = deps.now ?? (() => Date.now());

  const userOf = (ctx: Context): User => {
    const from = ctx.from;
    if (!from) throw new Error("update without sender");
    const existing = repo.getUser(from.id);
    if (existing?.active) return existing;
    // New user, or someone who blocked the bot earlier and is talking to it again.
    const user = repo.ensureUser(from.id, existing?.lang ?? detectLang(from.language_code), now());
    if (existing) planner.syncUser(user.id);
    return user;
  };

  // Block / unblock in a private chat.
  bot.on("my_chat_member", (ctx) => {
    if (ctx.chat.type !== "private") return;
    const status = ctx.myChatMember.new_chat_member.status;
    if (status === "kicked") {
      repo.updateUser(ctx.chat.id, { active: false });
      repo.cancelUserJobs(ctx.chat.id, now());
    } else if (status === "member" && repo.getUser(ctx.chat.id)) {
      repo.updateUser(ctx.chat.id, { active: true });
      planner.syncUser(ctx.chat.id);
    }
  });

  // Only private chats are supported for subscriptions; inline mode works anywhere.
  bot.chatType(["group", "supergroup", "channel"]).on("message", async (ctx, next) => {
    if (ctx.message.text?.startsWith("/")) {
      await ctx.reply("Напишіть мені в особисті повідомлення 🙂 / Please message me privately.");
      return;
    }
    await next();
  });

  // ---- onboarding --------------------------------------------------------

  const sendRegionChooser = async (ctx: Context, lang: Lang): Promise<void> => {
    const kb = new InlineKeyboard();
    for (const r of REGIONS) kb.text(r.name[lang], `reg:${r.id}`).row();
    await ctx.reply(t(lang).chooseRegion, { reply_markup: kb });
  };

  bot.command("start", async (ctx) => {
    const user = userOf(ctx);
    const s = t(user.lang);
    await ctx.reply(`${s.welcome(escapeHtml(ctx.from?.first_name ?? ""))}\n\n${s.disclaimer}`, {
      parse_mode: "HTML",
      link_preview_options: { is_disabled: true },
    });
    await sendRegionChooser(ctx, user.lang);
  });

  bot.command("add", async (ctx) => sendRegionChooser(ctx, userOf(ctx).lang));
  bot.callbackQuery("add", async (ctx) => {
    await ctx.answerCallbackQuery();
    await sendRegionChooser(ctx, userOf(ctx).lang);
  });

  bot.callbackQuery(/^reg:([\w-]+)$/, async (ctx) => {
    const user = userOf(ctx);
    const region = findRegion(ctx.match[1] ?? "");
    await ctx.answerCallbackQuery();
    if (!region) return;
    const stored = repo.getSchedule(region.id).flatMap((d) => Object.keys(d.groups));
    const groups = [...new Set(stored.length > 0 ? stored : region.defaultGroups)].sort(compareGroupIds);
    const perRow = groups.length > 24 ? 6 : 4;
    const kb = new InlineKeyboard();
    groups.forEach((g, i) => {
      kb.text(g, `grp:${region.id}:${g}`);
      if ((i + 1) % perRow === 0) kb.row();
    });
    await ctx.editMessageText(t(user.lang).chooseGroup(region.name[user.lang]), { reply_markup: kb });
  });

  bot.callbackQuery(/^grp:([\w-]+):([\d.]+)$/, async (ctx) => {
    const user = userOf(ctx);
    const [, regionId = "", groupId = ""] = ctx.match;
    await ctx.answerCallbackQuery();
    const kb = new InlineKeyboard();
    t(user.lang).labels.forEach((label, i) => {
      kb.text(label, `lbl:${regionId}:${groupId}:${i}`);
      if (i % 2 === 1) kb.row();
    });
    await ctx.editMessageText(t(user.lang).chooseLabel(groupId), { reply_markup: kb });
  });

  bot.callbackQuery(/^lbl:([\w-]+):([\d.]+):(\d)$/, async (ctx) => {
    const user = userOf(ctx);
    const [, regionId = "", groupId = "", idx = "0"] = ctx.match;
    const region = findRegion(regionId);
    const label = t(user.lang).labels[Number(idx)];
    await ctx.answerCallbackQuery();
    if (!region || !label) return;
    const sub = repo.addSubscription(user.id, regionId, groupId, label, now());
    planner.syncSubscription(sub, user);
    const s = t(user.lang);
    await ctx.editMessageText(s.subscribed(escapeHtml(label), groupId, escapeHtml(region.name[user.lang])), {
      parse_mode: "HTML",
      reply_markup: new InlineKeyboard().text(s.today, "day:today").text(s.tomorrow, "day:tomorrow").row().text(s.addMore, "add"),
    });
  });

  // ---- subscriptions -----------------------------------------------------

  const sendMySubs = async (ctx: Context): Promise<void> => {
    const user = userOf(ctx);
    const s = t(user.lang);
    const subs = repo.listSubscriptions(user.id);
    if (subs.length === 0) {
      await ctx.reply(s.noSubs);
      return;
    }
    const lines = subs.map((sub) => `• <b>${escapeHtml(sub.label)}</b>: ${s.group} ${sub.groupId}, ${escapeHtml(findRegion(sub.regionId)?.name[user.lang] ?? sub.regionId)}`);
    const kb = new InlineKeyboard();
    for (const sub of subs) kb.text(s.removeSub(sub.label), `del:${sub.id}`).row();
    kb.text(s.addMore, "add");
    await ctx.reply(`${s.mySubs}\n${lines.join("\n")}`, { parse_mode: "HTML", reply_markup: kb });
  };
  bot.command(["my", "subs"], sendMySubs);

  bot.callbackQuery(/^del:(\d+)$/, async (ctx) => {
    const user = userOf(ctx);
    repo.deleteSubscription(user.id, Number(ctx.match[1]));
    await ctx.answerCallbackQuery({ text: t(user.lang).removed });
    await ctx.deleteMessage().catch(() => undefined);
    await sendMySubs(ctx);
  });

  bot.command("stop", async (ctx) => {
    const user = userOf(ctx);
    for (const sub of repo.listSubscriptions(user.id)) repo.deleteSubscription(user.id, sub.id);
    await ctx.reply(t(user.lang).stopped);
  });

  // ---- schedules ---------------------------------------------------------

  const sendSchedules = async (ctx: Context, which: Which): Promise<void> => {
    const user = userOf(ctx);
    const subs = repo.listSubscriptions(user.id);
    if (subs.length === 0) {
      await ctx.reply(t(user.lang).noSubs);
      return;
    }
    for (const sub of subs) {
      const view = buildScheduleView(repo, health, sub, which, user.lang, now(), ctx.me.username);
      const cached = repo.getPhoto(view.photoKey);
      const captionFits = view.caption.length <= 1000;
      const opts = { caption: captionFits ? view.caption : undefined, parse_mode: "HTML" as const };
      try {
        const msg = cached
          ? await ctx.replyWithPhoto(cached, opts)
          : await ctx.replyWithPhoto(new InputFile(view.renderPng(), `schedule-${view.day}.png`), opts);
        const fileId = msg.photo.at(-1)?.file_id;
        if (!cached && fileId) repo.putPhoto(view.photoKey, fileId, now());
      } catch (e) {
        // Image rendering or upload failed: the text alone is still useful.
        logger.warn("photo send failed, falling back to text", e);
        await ctx.reply(view.caption, { parse_mode: "HTML" });
        continue;
      }
      if (!captionFits) await ctx.reply(view.caption, { parse_mode: "HTML" });
    }
  };

  bot.command("today", (ctx) => sendSchedules(ctx, "today"));
  bot.command("tomorrow", (ctx) => sendSchedules(ctx, "tomorrow"));
  bot.callbackQuery(/^day:(today|tomorrow)$/, async (ctx) => {
    await ctx.answerCallbackQuery();
    await sendSchedules(ctx, ctx.match[1] as Which);
  });

  // ---- settings ----------------------------------------------------------

  const settingsKeyboard = (user: User): InlineKeyboard => {
    const s = t(user.lang);
    const mins = (n: number): string => (n === 0 ? s.off : s.minutes(n));
    const quiet =
      user.quietStart === null || user.quietEnd === null ? s.off : `${formatMinute(user.quietStart)}–${formatMinute(user.quietEnd)}`;
    return new InlineKeyboard()
      .text(s.leadOff(mins(user.leadOffMin)), "set:off")
      .row()
      .text(s.leadOn(mins(user.leadOnMin)), "set:on")
      .row()
      .text(s.quiet(quiet), "set:quiet")
      .row()
      .text(s.possibleToggle(user.notifyPossible), "set:poss")
      .row()
      .text(s.changesToggle(user.notifyChanges), "set:chg")
      .row()
      .text(s.langToggle, "set:lang");
  };

  bot.command("settings", async (ctx) => {
    const user = userOf(ctx);
    await ctx.reply(t(user.lang).settingsTitle, { reply_markup: settingsKeyboard(user) });
  });

  bot.callbackQuery(/^set:(off|on|quiet|poss|chg|lang)$/, async (ctx) => {
    const user = userOf(ctx);
    const next = <T>(options: readonly T[], current: T, eq: (a: T, b: T) => boolean = (a, b) => a === b): T => {
      const i = options.findIndex((o) => eq(o, current));
      return options[(i + 1) % options.length] as T;
    };
    switch (ctx.match[1]) {
      case "off":
        repo.updateUser(user.id, { leadOffMin: next(LEAD_OFF_OPTIONS, user.leadOffMin) });
        break;
      case "on":
        repo.updateUser(user.id, { leadOnMin: next(LEAD_ON_OPTIONS, user.leadOnMin) });
        break;
      case "quiet": {
        const current = user.quietStart === null || user.quietEnd === null ? null : ([user.quietStart, user.quietEnd] as [number, number]);
        const q = next<[number, number] | null>(QUIET_OPTIONS, current, (a, b) => JSON.stringify(a) === JSON.stringify(b));
        repo.updateUser(user.id, { quietStart: q?.[0] ?? null, quietEnd: q?.[1] ?? null });
        break;
      }
      case "poss":
        repo.updateUser(user.id, { notifyPossible: !user.notifyPossible });
        break;
      case "chg":
        repo.updateUser(user.id, { notifyChanges: !user.notifyChanges });
        break;
      case "lang":
        repo.updateUser(user.id, { lang: user.lang === "uk" ? "en" : "uk" });
        break;
    }
    const updated = repo.getUser(user.id) ?? user;
    planner.syncUser(user.id);
    await ctx.answerCallbackQuery({ text: t(updated.lang).saved });
    await ctx.editMessageText(t(updated.lang).settingsTitle, { reply_markup: settingsKeyboard(updated) });
  });

  // ---- info --------------------------------------------------------------

  bot.command("help", async (ctx) => {
    const user = userOf(ctx);
    await ctx.reply(t(user.lang).help.replace("{bot}", ctx.me.username ?? "bot"));
  });

  bot.command("about", async (ctx) => {
    const user = userOf(ctx);
    const s = t(user.lang);
    await ctx.reply(`${s.about(deps.siteUrl)}\n\n${s.disclaimer}`, { parse_mode: "HTML", link_preview_options: { is_disabled: true } });
  });

  bot.command("sources", async (ctx) => {
    const user = userOf(ctx);
    const s = t(user.lang);
    const lines = PROVIDERS.map((p) => {
      const h = health.getSnapshot(p.id);
      const status = h.failing ? s.sourceFailing : h.lastOkAt ? s.sourceOk(ago(now() - h.lastOkAt, user.lang)) : s.sourceNever;
      return s.sourceLine(escapeHtml(p.name[user.lang]), p.sourcePage, status);
    });
    await ctx.reply(`${s.sourcesTitle}\n${lines.join("\n")}\n\n${s.disclaimer}`, {
      parse_mode: "HTML",
      link_preview_options: { is_disabled: true },
    });
  });

  bot.command("health", async (ctx) => {
    if (!deps.adminChatId || ctx.from?.id !== deps.adminChatId) {
      await ctx.reply(t(userOf(ctx).lang).notAdmin);
      return;
    }
    const users = repo.countUsers();
    const lines = PROVIDERS.map((p) => {
      const h = repo.getHealth(p.id);
      const ok = h.lastOkAt ? `${ago(now() - h.lastOkAt, "en")} ago` : "never";
      return `• <b>${p.id}</b>: ok ${ok}, failures ${h.consecutiveFailures}${h.lastError ? `\n  <code>${escapeHtml(h.lastError.slice(0, 200))}</code>` : ""}`;
    });
    await ctx.reply(
      `${lines.join("\n")}\n\nusers: ${users.active}/${users.total}, subscriptions: ${repo.countSubscriptions()}\n` +
        `jobs pending ${repo.countJobs("pending")}, done ${repo.countJobs("done")}, failed ${repo.countJobs("failed")}`,
      { parse_mode: "HTML" },
    );
  });

  // ---- inline mode -------------------------------------------------------

  bot.on("inline_query", async (ctx) => {
    const from = ctx.inlineQuery.from;
    const user = repo.getUser(from.id);
    const lang = user?.lang ?? detectLang(from.language_code);
    const s = t(lang);
    const query = ctx.inlineQuery.query.trim().toLowerCase();

    const targets: { regionId: string; groupId: string; label: string }[] = [];
    const groupInQuery = /(\d{1,2}(?:\.\d{1,2})?)/.exec(query)?.[1];
    if (groupInQuery) {
      // "3.1" or "львів 3.1": any region that has this group, not only the user's own.
      const words = query.replace(groupInQuery, "").trim();
      for (const r of REGIONS) {
        const hasGroup = repo.getSchedule(r.id).some((d) => groupInQuery in d.groups) || r.defaultGroups.includes(groupInQuery);
        const nameMatch = !words || `${r.name.uk} ${r.name.en} ${r.id}`.toLowerCase().includes(words);
        if (hasGroup && nameMatch) targets.push({ regionId: r.id, groupId: groupInQuery, label: r.name[lang].replace(/\s*\(.*\)$/, "") });
      }
    } else if (user) {
      for (const sub of repo.listSubscriptions(user.id)) {
        if (!query || sub.label.toLowerCase().includes(query)) targets.push(sub);
      }
    }

    const results: InlineQueryResult[] = [];
    for (const target of targets.slice(0, 5)) {
      for (const which of ["today", "tomorrow"] as const) {
        const view = buildScheduleView(repo, health, target, which, lang, now(), ctx.me.username);
        const id = `${which}:${view.photoKey.slice(0, 40)}`;
        const title = s.inlineTitle(target.label, target.groupId, which === "today" ? s.today : s.tomorrow);
        const cached = repo.getPhoto(view.photoKey);
        if (cached && view.caption.length <= 1000) {
          results.push(InlineQueryResultBuilder.photoCached(id, cached, { title, caption: view.caption, parse_mode: "HTML" }));
        } else {
          results.push(
            InlineQueryResultBuilder.article(id, title, {
              description: view.caption.replace(/<[^>]+>/g, "").split("\n").slice(3, 6).join(" "),
            }).text(view.caption, { parse_mode: "HTML" }),
          );
        }
      }
    }
    await ctx.answerInlineQuery(results, {
      cache_time: 60,
      is_personal: true,
      ...(results.length === 0 ? { button: { text: s.inlineNoSubs, start_parameter: "inline" } } : {}),
    });
  });

  bot.catch((err) => {
    const e = err.error;
    if (e instanceof GrammyError && e.error_code === 400 && /message is not modified/.test(e.description)) return;
    logger.error(`bot error in update ${err.ctx.update.update_id}`, e);
  });

  return bot;
}

function ago(ms: number, lang: Lang): string {
  const min = Math.max(0, Math.round(ms / 60_000));
  if (min < 60) return lang === "uk" ? `${min} хв` : `${min} min`;
  const h = Math.round(min / 60);
  return lang === "uk" ? `${h} год` : `${h} h`;
}

/** Commands, descriptions and the "about" text shown in the bot profile. */
export async function configureBotProfile(bot: Bot, siteUrl?: string): Promise<void> {
  const commands = {
    uk: [
      ["today", "Графік на сьогодні"],
      ["tomorrow", "Графік на завтра"],
      ["my", "Мої черги"],
      ["add", "Додати чергу"],
      ["settings", "Налаштування"],
      ["sources", "Джерела даних"],
      ["about", "Про бота"],
      ["help", "Допомога"],
    ],
    en: [
      ["today", "Today's schedule"],
      ["tomorrow", "Tomorrow's schedule"],
      ["my", "My queues"],
      ["add", "Add a queue"],
      ["settings", "Settings"],
      ["sources", "Data sources"],
      ["about", "About"],
      ["help", "Help"],
    ],
  } as const;
  const toCmds = (list: readonly (readonly [string, string])[]) => list.map(([command, description]) => ({ command, description }));
  await bot.api.setMyCommands(toCmds(commands.uk));
  await bot.api.setMyCommands(toCmds(commands.uk), { language_code: "uk" });
  await bot.api.setMyCommands(toCmds(commands.en), { language_code: "en" });

  const site = siteUrl ? ` ${siteUrl}` : "";
  await bot.api.setMyShortDescription(`Неофіційні нагадування про планові відключення світла.${site}`.slice(0, 120));
  await bot.api.setMyShortDescription(`Unofficial reminders about scheduled power outages in Ukraine.${site}`.slice(0, 120), {
    language_code: "en",
  });
  await bot.api.setMyDescription(
    "Нагадую про планові відключення світла за публічними графіками обленерго: попередження перед відключенням і перед появою світла, зміни графіка, картинка графіка на сьогодні й завтра.\n\nНеофіційний бот, не повʼязаний з енергокомпаніями.".slice(0, 512),
  );
  await bot.api.setMyDescription(
    "Reminders about scheduled power outages based on public schedules of Ukrainian grid operators: warnings before outages and before power returns, schedule changes, today/tomorrow schedule images.\n\nUnofficial, not affiliated with any energy company.".slice(0, 512),
    { language_code: "en" },
  );
}
