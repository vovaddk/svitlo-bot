import { z } from "zod";

const boolish = z
  .string()
  .optional()
  .transform((v) => v === "1" || v?.toLowerCase() === "true");

const schema = z
  .object({
    BOT_TOKEN: z.string().optional(),
    ADMIN_CHAT_ID: z
      .string()
      .optional()
      .transform((v) => (v ? Number(v) : undefined))
      .pipe(z.number().int().optional()),
    DATABASE_PATH: z.string().default("./data/svitlo-bot.db"),
    POLL_INTERVAL_MINUTES: z.coerce.number().int().min(3).max(120).default(5),
    SVITLO_SITE_URL: z.url().optional().or(z.literal("").transform(() => undefined)),
    CONTACT_URL: z.string().default("https://github.com/vovaddk/svitlo-bot"),
    DRY_RUN: boolish,
    LOG_LEVEL: z.enum(["debug", "info", "warn", "error"]).default("info"),
  })
  .refine((c) => c.DRY_RUN || (c.BOT_TOKEN && c.BOT_TOKEN.length > 20), {
    message: "BOT_TOKEN is required unless DRY_RUN=1",
    path: ["BOT_TOKEN"],
  });

export type Config = z.infer<typeof schema> & { fixtures: boolean; userAgent: string };

export const PRODUCT_TOKEN = "svitlo-bot";
export const VERSION = "0.1.0";

export function loadConfig(env: NodeJS.ProcessEnv, argv: readonly string[]): Config {
  const parsed = schema.safeParse(env);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ");
    throw new Error(`Invalid configuration: ${issues}`);
  }
  return {
    ...parsed.data,
    fixtures: argv.includes("--fixtures"),
    userAgent: `${PRODUCT_TOKEN}/${VERSION} (+${parsed.data.CONTACT_URL}; unofficial outage notifier)`,
  };
}
