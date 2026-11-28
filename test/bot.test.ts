import type { BotConfig, Context } from "grammy";
import { describe, expect, it } from "vitest";
import { createBot } from "../src/bot/app.ts";
import { silentLogger } from "../src/logger.ts";
import { parseLoeHtml } from "../src/providers/loe.ts";
import { fixture, kyiv, setup } from "./helpers.ts";

/**
 * Drives the real grammY bot with synthetic updates. Outgoing Bot API calls are
 * intercepted by an API transformer, so no network or token is needed.
 */
function harness() {
  const w = setup(kyiv("2026-11-27T10:00"));
  const loeItem = JSON.parse(fixture("loe/today-2026-11-27.json")) as { rawHtml: string };
  w.repo.replaceSchedule("lviv", [parseLoeHtml(loeItem.rawHtml)], "2026-11-27", w.clock.ms);

  const botInfo = {
    id: 999,
    is_bot: true,
    first_name: "Svitlo",
    username: "svitlo_test_bot",
    can_join_groups: false,
    can_read_all_group_messages: false,
    supports_inline_queries: true,
  } as unknown as BotConfig<Context>["botInfo"];
  const bot = createBot("999:TEST", {
    repo: w.repo,
    planner: w.planner,
    health: w.health,
    logger: silentLogger,
    now: w.clock.now,
    adminChatId: 1,
    botInfo,
  });

  const calls: { method: string; payload: Record<string, unknown> }[] = [];
  let photoSeq = 0;
  bot.api.config.use((_prev, method, payload) => {
    calls.push({ method, payload: payload });
    const message = { message_id: calls.length, date: 0, chat: { id: 42, type: "private" as const, first_name: "Оля" } };
    const result =
      method === "sendPhoto"
        ? { ...message, photo: [{ file_id: `photo-${++photoSeq}`, file_unique_id: "u", width: 1080, height: 600 }] }
        : method === "sendMessage" || method === "editMessageText"
          ? message
          : true;
    return Promise.resolve({ ok: true as const, result: result as never });
  });

  let updateId = 0;
  const from = { id: 42, is_bot: false, first_name: "Оля", language_code: "uk" };
  const chat = { id: 42, type: "private" as const, first_name: "Оля" };
  const text = (t: string) => {
    const entities = t.startsWith("/") ? [{ type: "bot_command" as const, offset: 0, length: t.split(" ")[0]!.length }] : [];
    return bot.handleUpdate({ update_id: ++updateId, message: { message_id: updateId, date: 0, chat, from, text: t, entities } });
  };
  const press = (data: string) =>
    bot.handleUpdate({
      update_id: ++updateId,
      callback_query: { id: String(updateId), from, chat_instance: "x", data, message: { message_id: 1, date: 0, chat, text: "..." } },
    });
  const inline = (query: string) =>
    bot.handleUpdate({ update_id: ++updateId, inline_query: { id: "iq", from, query, offset: "" } });
  const last = (method: string) => [...calls].reverse().find((c) => c.method === method)?.payload;
  return { ...w, bot, calls, text, press, inline, last };
}

const buttons = (payload: Record<string, unknown> | undefined): string[] =>
  ((payload?.reply_markup as { inline_keyboard?: { callback_data?: string }[][] } | undefined)?.inline_keyboard ?? [])
    .flat()
    .map((b) => b.callback_data ?? "");

describe("bot onboarding and commands", () => {
  it("walks a new user through region -> queue -> label and plans reminders", async () => {
    const h = harness();
    await h.text("/start");
    const welcome = h.calls.find((c) => c.method === "sendMessage")!.payload;
    expect(welcome.text).toContain("неофіційний");
    expect(buttons(h.last("sendMessage"))).toEqual(["reg:kyiv", "reg:lviv", "reg:khmelnytskyi", "reg:cherkasy"]);

    await h.press("reg:lviv");
    expect(buttons(h.last("editMessageText"))).toContain("grp:lviv:4.2");

    await h.press("grp:lviv:4.2");
    expect(buttons(h.last("editMessageText"))).toEqual(["lbl:lviv:4.2:0", "lbl:lviv:4.2:1", "lbl:lviv:4.2:2", "lbl:lviv:4.2:3"]);

    await h.press("lbl:lviv:4.2:0");
    expect(h.last("editMessageText")!.text).toContain("Додано");
    expect(h.repo.listSubscriptions(42)).toMatchObject([{ regionId: "lviv", groupId: "4.2", label: "🏠 Дім" }]);
    // At 10:00 queue 4.2 is inside the 08:00-10:30 outage (power-back reminder at 10:20);
    // 14:00-17:30 is ahead (warning at 13:45, power-back reminder at 17:20).
    expect(h.repo.countJobs("pending")).toBe(3);
  });

  it("sends today's schedule as a rendered image, then reuses Telegram's file_id", async () => {
    const h = harness();
    h.repo.ensureUser(42, "uk", h.clock.ms);
    h.repo.addSubscription(42, "lviv", "4.2", "Дім", h.clock.ms);

    await h.text("/today");
    const first = h.last("sendPhoto")!;
    expect(first.photo).toHaveProperty("filename", "schedule-2026-11-27.png");
    expect(first.caption).toContain("14:00–17:30");

    await h.text("/today");
    expect(h.last("sendPhoto")!.photo).toBe("photo-1");

    await h.text("/tomorrow");
    expect(h.last("sendPhoto")!.caption).toContain("Немає даних");
  });

  it("cycles settings and re-plans", async () => {
    const h = harness();
    h.repo.ensureUser(42, "uk", h.clock.ms);
    h.repo.addSubscription(42, "lviv", "4.2", "Дім", h.clock.ms);
    await h.text("/settings");
    expect(buttons(h.last("sendMessage"))).toEqual(["set:off", "set:on", "set:quiet", "set:poss", "set:chg", "set:lang"]);
    await h.press("set:off"); // 15 -> 30
    await h.press("set:quiet"); // off -> 22:00-07:00
    await h.press("set:lang");
    const user = h.repo.getUser(42)!;
    expect(user).toMatchObject({ leadOffMin: 30, quietStart: 22 * 60, quietEnd: 7 * 60, lang: "en" });
    expect(h.last("editMessageText")!.text).toBe("⚙️ Settings");
  });

  it("lists and removes subscriptions", async () => {
    const h = harness();
    h.repo.ensureUser(42, "uk", h.clock.ms);
    const sub = h.repo.addSubscription(42, "lviv", "4.2", "Дім", h.clock.ms);
    await h.text("/my");
    expect(buttons(h.last("sendMessage"))).toEqual([`del:${sub.id}`, "add"]);
    await h.press(`del:${sub.id}`);
    expect(h.repo.listSubscriptions(42)).toEqual([]);
  });

  it("shows sources with links and keeps /health for the admin", async () => {
    const h = harness();
    await h.text("/sources");
    expect(h.last("sendMessage")!.text).toContain('href="https://poweron.loe.lviv.ua/"');
    await h.text("/health");
    expect(h.last("sendMessage")!.text).toContain("адміністратора");
  });

  it("answers inline queries for the user's queues and for any queue number", async () => {
    const h = harness();
    h.repo.ensureUser(42, "uk", h.clock.ms);
    h.repo.addSubscription(42, "lviv", "4.2", "Дім", h.clock.ms);

    await h.inline("");
    const own = h.last("answerInlineQuery")!.results as { type: string; title: string }[];
    expect(own.map((r) => r.title)).toEqual(["Дім · черга 4.2 · Сьогодні", "Дім · черга 4.2 · Завтра"]);

    await h.inline("львів 1.1");
    const any = h.last("answerInlineQuery")!.results as { title: string; input_message_content: { message_text: string } }[];
    expect(any[0]!.title).toBe("Львівщина · черга 1.1 · Сьогодні");
    expect(any[0]!.input_message_content.message_text).toContain("21:00–24:00");

    // After /today the image is cached, so inline sharing can send the picture itself.
    await h.text("/today");
    await h.inline("");
    expect((h.last("answerInlineQuery")!.results as { type: string }[])[0]!.type).toBe("photo");
  });
});
