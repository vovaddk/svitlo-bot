import { GrammyError, HttpError, InlineKeyboard, type Api } from "grammy";
import type { Repo } from "../db/repo.ts";
import { SendError, type OutgoingMessage, type Sender } from "../notify/dispatcher.ts";
import { t } from "./i18n.ts";

const PERMANENT_400 = /chat not found|user is deactivated|bot was kicked|have no rights|PEER_ID_INVALID/i;

/** Sends dispatcher messages through the Bot API and classifies failures. */
export class TelegramSender implements Sender {
  private readonly api: Api;
  private readonly repo: Repo;
  constructor(api: Api, repo: Repo) {
    this.api = api;
    this.repo = repo;
  }

  async send(msg: OutgoingMessage): Promise<void> {
    const lang = this.repo.getUser(msg.chatId)?.lang ?? "uk";
    const s = t(lang);
    try {
      await this.api.sendMessage(msg.chatId, msg.html, {
        parse_mode: "HTML",
        disable_notification: msg.silent,
        link_preview_options: { is_disabled: true },
        ...(msg.withScheduleButtons
          ? { reply_markup: new InlineKeyboard().text(s.today, "day:today").text(s.tomorrow, "day:tomorrow") }
          : {}),
      });
    } catch (e) {
      if (e instanceof GrammyError) {
        if (e.error_code === 403 || (e.error_code === 400 && PERMANENT_400.test(e.description))) {
          throw new SendError(e.description, { permanent: true });
        }
        if (e.error_code === 429) {
          throw new SendError(e.description, { retryAfterSec: e.parameters.retry_after ?? 5 });
        }
        throw new SendError(`${e.error_code} ${e.description}`);
      }
      if (e instanceof HttpError) throw new SendError(`network: ${e.message}`);
      throw e;
    }
  }
}

/** DRY_RUN transport: logs instead of sending. */
export class LogSender implements Sender {
  private readonly log: (line: string) => void;
  constructor(log: (line: string) => void) {
    this.log = log;
  }
  send(msg: OutgoingMessage): Promise<void> {
    this.log(`[dry-run] to ${msg.chatId}${msg.silent ? " (silent)" : ""}:\n${msg.html}`);
    return Promise.resolve();
  }
}
