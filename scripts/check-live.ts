/**
 * Fetches every live source once (politely: robots.txt, conditional requests,
 * host spacing) and prints what the parsers make of it. Use it to check that
 * the adapters still match the real pages.
 *
 *   npm run check:live
 */
import { PRODUCT_TOKEN, VERSION } from "../src/config.ts";
import { openDb } from "../src/db/db.ts";
import { Repo } from "../src/db/repo.ts";
import { totalMinutes } from "../src/domain/normalize.ts";
import { checkPlausibility } from "../src/domain/plausibility.ts";
import { PoliteFetcher } from "../src/fetch/politeFetcher.ts";
import { createLogger } from "../src/logger.ts";
import { PROVIDERS } from "../src/providers/registry.ts";
import { laterWins, type ParsedPart, type SourceRequest } from "../src/providers/types.ts";

const repo = new Repo(openDb("./data/check-live.db"));
const fetcher = new PoliteFetcher(repo, {
  userAgent: `${PRODUCT_TOKEN}/${VERSION} (+https://github.com/vovaddk/svitlo-bot; unofficial outage notifier)`,
  productToken: PRODUCT_TOKEN,
  logger: createLogger("info"),
});

let failures = 0;
const now = Date.now();
for (const provider of PROVIDERS) {
  console.log(`\n=== ${provider.id} (${provider.sourcePage})`);
  try {
    const queue: SourceRequest[] = [...provider.requests()];
    const parts: ParsedPart[] = [];
    while (queue.length > 0) {
      const req = queue.shift()!;
      const outcome = await fetcher.fetch(req.url, req.accept);
      if (outcome.kind === "backoff") {
        console.log(`  ${req.key}: backing off until ${new Date(outcome.retryAt).toISOString()}`);
        continue;
      }
      console.log(`  ${req.key} [${outcome.kind}] ${req.url}`);
      if (provider.followUps) queue.push(...provider.followUps(req, outcome.body, { nowMs: now }));
      const { days, warnings } = provider.parse(req, outcome.body, { nowMs: now });
      for (const w of warnings) console.log(`    warning: ${w}`);
      parts.push({ request: req, days });
    }
    const days = provider.combine ? provider.combine(parts, { nowMs: now }) : laterWins(parts);
    if (days.length === 0) console.log("  (nothing published)");
    for (const d of days) {
      const groups = Object.entries(d.groups);
      const withOutages = groups.filter(([, ivs]) => ivs.length > 0).length;
      const avg = groups.length ? Math.round(groups.reduce((s, [, ivs]) => s + totalMinutes(ivs, "definite"), 0) / groups.length) : 0;
      console.log(`  → ${d.day} ${d.status.padEnd(10)} groups=${groups.length} withOutages=${withOutages} avgOff=${avg}min asOf=${d.sourceUpdatedAt ?? "-"}`);
    }
    const report = days.length ? checkPlausibility(days, [], now) : { errors: [], warnings: [] };
    for (const e of report.errors) console.log(`  IMPLAUSIBLE: ${e}`);
    if (report.errors.length) failures++;
  } catch (e) {
    failures++;
    console.log(`  FAILED ${(e as Error).message}`);
  }
}
console.log(failures ? `\n${failures} problem(s)` : "\nall sources OK");
process.exitCode = failures ? 1 : 0;
