import type { Lang } from "../db/repo.ts";

/** UI strings. Ukrainian is the primary language; English mirrors it. */
const uk = {
  disclaimer:
    "ℹ️ Це <b>неофіційний</b> бот. Дані беруться з публічних сторінок обленерго та постачальників і можуть запізнюватися. Остаточну інформацію перевіряйте на сайті вашого оператора.",
  welcome: (name: string) =>
    `Привіт, ${name}! Я нагадую про планові відключення світла за графіками погодинних відключень.\n\nОберіть регіон, щоб додати свою чергу (наприклад, дім), а потім ще одну — наприклад, офіс.`,
  chooseRegion: "Оберіть регіон / оператора:",
  chooseGroup: (region: string) => `${region}\n\nОберіть вашу чергу (групу). Її можна знайти на сайті обленерго за адресою або в рахунку.`,
  chooseLabel: (group: string) => `Черга ${group}. Як підписати цю адресу?`,
  labels: ["🏠 Дім", "🏢 Офіс", "👵 Батьки", "📍 Інше"],
  subscribed: (label: string, group: string, region: string) =>
    `✅ Додано: <b>${label}</b> — черга ${group}, ${region}.\n\nЯ попереджу перед відключенням і повідомлю, коли графік зміниться. Налаштування: /settings`,
  noSubs: "У вас ще немає черг. Додайте першу: /add",
  mySubs: "Ваші черги:",
  removeSub: (label: string) => `🗑 Видалити «${label}»`,
  removed: "Видалено.",
  addMore: "➕ Додати чергу",
  stopped: "Усі підписки видалено. Повернутися: /start",
  today: "Сьогодні",
  tomorrow: "Завтра",
  group: "Черга",
  noOutages: "✅ Відключень не заплановано",
  waiting: "⏳ Графік ще не опубліковано",
  emergency: "🚨 Діють екстрені відключення: графік може не діяти",
  unknownDay: "❔ Немає даних на цей день",
  possible: "можливо",
  totalOff: (h: string) => `Без світла: ${h}`,
  hoursMinutes: (h: number, m: number) => (m ? `${h} год ${m} хв` : `${h} год`),
  updated: (t: string, source: string) => `Оновлено: ${t} · джерело: ${source}`,
  untilTomorrow: "(завтра)",
  // notifications
  offSoon: (lead: number, label: string, group: string, range: string) =>
    `⚠️ Через ${lead} хв відключення світла\n<b>${label}</b> · черга ${group}\n${range}`,
  offSoonPossible: (lead: number, label: string, group: string, range: string) =>
    `🟡 Через ${lead} хв <b>можливе</b> відключення\n<b>${label}</b> · черга ${group}\n${range}`,
  offNow: (label: string, group: string, range: string) =>
    `⚠️ Незабаром відключення світла\n<b>${label}</b> · черга ${group}\n${range}`,
  onSoon: (lead: number, label: string, group: string, time: string) =>
    `💡 Приблизно через ${lead} хв світло має повернутися (о ${time})\n<b>${label}</b> · черга ${group}`,
  possiblePart: (range: string) => `(частина можлива: ${range})`,
  changedTitle: (day: string) => `🔄 Графік на ${day} змінився`,
  publishedTitle: (day: string) => `📅 Опубліковано графік на ${day}`,
  was: "Було",
  now: "Стало",
  // settings
  settingsTitle: "⚙️ Налаштування",
  leadOff: (v: string) => `Попередження до відключення: ${v}`,
  leadOn: (v: string) => `Попередження до появи світла: ${v}`,
  quiet: (v: string) => `Тихі години (без звуку): ${v}`,
  possibleToggle: (on: boolean) => `Можливі відключення: ${on ? "так" : "ні"}`,
  changesToggle: (on: boolean) => `Повідомляти про зміни графіка: ${on ? "так" : "ні"}`,
  langToggle: "🌐 Мова: українська",
  off: "вимк.",
  minutes: (n: number) => `${n} хв`,
  saved: "Збережено ✅",
  // misc
  help:
    "Команди:\n/today — графік на сьогодні\n/tomorrow — графік на завтра\n/my — мої черги\n/add — додати чергу\n/settings — налаштування\n/sources — джерела даних\n/about — про бота\n/stop — відписатися\n\nУ будь-якому чаті наберіть @{bot} — і поділіться графіком.",
  about: (site?: string) =>
    `⚡️ <b>Svitlo Bot</b>: неофіційні нагадування про планові відключення.\n\nБот не повʼязаний з жодною енергокомпанією. Дані беруться з публічних графіків, посилання: /sources.\n\nВідкритий код: github.com/vovaddk/svitlo-bot${site ? `\nКалькулятор резервного живлення: ${site}` : ""}`,
  sourcesTitle: "📡 Джерела даних (публічні сторінки операторів):",
  sourceLine: (name: string, url: string, status: string) => `• <a href="${url}">${name}</a>: ${status}`,
  sourceOk: (ago: string) => `оновлено ${ago} тому`,
  sourceFailing: "⚠️ тимчасово недоступне",
  sourceNever: "ще не завантажено",
  inlineNoSubs: "Додайте чергу в боті, щоб ділитися графіком",
  inlineTitle: (label: string, group: string, day: string) => `${label} · черга ${group} · ${day}`,
  notAdmin: "Команда лише для адміністратора.",
  errorGeneric: "Щось пішло не так. Спробуйте ще раз трохи згодом.",
  dataStale: "⚠️ Дані можуть бути застарілими: джерело давно не відповідало.",
};

export type Strings = typeof uk;

const en: Strings = {
  disclaimer:
    "ℹ️ This is an <b>unofficial</b> bot. Data comes from public pages of grid operators and suppliers and may lag behind. Always double-check on your operator's website.",
  welcome: (name: string) =>
    `Hi, ${name}! I remind you about scheduled power outages (hourly outage schedules).\n\nPick a region to add your queue (e.g. home), then another one (e.g. office).`,
  chooseRegion: "Choose a region / operator:",
  chooseGroup: (region: string) => `${region}\n\nPick your queue (group). You can look it up by address on the operator's website or on your bill.`,
  chooseLabel: (group: string) => `Queue ${group}. How should I label this address?`,
  labels: ["🏠 Home", "🏢 Office", "👵 Parents", "📍 Other"],
  subscribed: (label: string, group: string, region: string) =>
    `✅ Added: <b>${label}</b>: queue ${group}, ${region}.\n\nI'll warn you before outages and tell you when the schedule changes. Settings: /settings`,
  noSubs: "You have no queues yet. Add one: /add",
  mySubs: "Your queues:",
  removeSub: (label: string) => `🗑 Remove “${label}”`,
  removed: "Removed.",
  addMore: "➕ Add queue",
  stopped: "All subscriptions removed. Come back: /start",
  today: "Today",
  tomorrow: "Tomorrow",
  group: "Queue",
  noOutages: "✅ No outages planned",
  waiting: "⏳ Schedule not published yet",
  emergency: "🚨 Emergency shutdowns in effect: the schedule may not apply",
  unknownDay: "❔ No data for this day",
  possible: "possible",
  totalOff: (h: string) => `Without power: ${h}`,
  hoursMinutes: (h: number, m: number) => (m ? `${h} h ${m} min` : `${h} h`),
  updated: (t: string, source: string) => `Updated: ${t} · source: ${source}`,
  untilTomorrow: "(tomorrow)",
  offSoon: (lead: number, label: string, group: string, range: string) =>
    `⚠️ Power outage in ${lead} min\n<b>${label}</b> · queue ${group}\n${range}`,
  offSoonPossible: (lead: number, label: string, group: string, range: string) =>
    `🟡 <b>Possible</b> outage in ${lead} min\n<b>${label}</b> · queue ${group}\n${range}`,
  offNow: (label: string, group: string, range: string) =>
    `⚠️ Power outage soon\n<b>${label}</b> · queue ${group}\n${range}`,
  onSoon: (lead: number, label: string, group: string, time: string) =>
    `💡 Power should be back in about ${lead} min (at ${time})\n<b>${label}</b> · queue ${group}`,
  possiblePart: (range: string) => `(partly possible: ${range})`,
  changedTitle: (day: string) => `🔄 Schedule for ${day} changed`,
  publishedTitle: (day: string) => `📅 Schedule for ${day} published`,
  was: "Before",
  now: "Now",
  settingsTitle: "⚙️ Settings",
  leadOff: (v: string) => `Warn before outage: ${v}`,
  leadOn: (v: string) => `Warn before power returns: ${v}`,
  quiet: (v: string) => `Quiet hours (silent): ${v}`,
  possibleToggle: (on: boolean) => `Possible outages: ${on ? "on" : "off"}`,
  changesToggle: (on: boolean) => `Schedule change alerts: ${on ? "on" : "off"}`,
  langToggle: "🌐 Language: English",
  off: "off",
  minutes: (n: number) => `${n} min`,
  saved: "Saved ✅",
  help:
    "Commands:\n/today: today's schedule\n/tomorrow: tomorrow's schedule\n/my: my queues\n/add: add a queue\n/settings: settings\n/sources: data sources\n/about: about\n/stop: unsubscribe\n\nIn any chat type @{bot} to share a schedule.",
  about: (site?: string) =>
    `⚡️ <b>Svitlo Bot</b>: unofficial reminders about scheduled power outages in Ukraine.\n\nNot affiliated with any energy company. Data comes from public schedules, see /sources.\n\nOpen source: github.com/vovaddk/svitlo-bot${site ? `\nBackup power calculator: ${site}` : ""}`,
  sourcesTitle: "📡 Data sources (public operator pages):",
  sourceLine: (name: string, url: string, status: string) => `• <a href="${url}">${name}</a>: ${status}`,
  sourceOk: (ago: string) => `updated ${ago} ago`,
  sourceFailing: "⚠️ temporarily unavailable",
  sourceNever: "not loaded yet",
  inlineNoSubs: "Add a queue in the bot to share schedules",
  inlineTitle: (label: string, group: string, day: string) => `${label} · queue ${group} · ${day}`,
  notAdmin: "Admin-only command.",
  errorGeneric: "Something went wrong. Please try again a bit later.",
  dataStale: "⚠️ Data may be outdated: the source has not responded for a while.",
};

const STRINGS: Record<Lang, Strings> = { uk, en };

export function t(lang: Lang): Strings {
  return STRINGS[lang];
}

export function detectLang(languageCode: string | undefined): Lang {
  return languageCode?.toLowerCase().startsWith("en") ? "en" : "uk";
}

export function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}
