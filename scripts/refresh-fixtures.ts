/**
 * Records today's live responses as new fixtures (test/fixtures/<provider>/<key>-<date>.<ext>).
 * Run it when a source changes its layout: commit the new fixture together with
 * the parser fix and a test that uses it. Existing fixtures are never overwritten.
 *
 *   npm run fixtures:refresh
 */
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PRODUCT_TOKEN, VERSION } from "../src/config.ts";
import { openDb } from "../src/db/db.ts";
import { Repo } from "../src/db/repo.ts";
import { PoliteFetcher } from "../src/fetch/politeFetcher.ts";
import { FIXTURE_DIR } from "../src/fixtureMode.ts";
import { PROVIDERS } from "../src/providers/registry.ts";
import { dayKeyOf } from "../src/time/kyiv.ts";

const repo = new Repo(openDb(":memory:"));
const fetcher = new PoliteFetcher(repo, {
  userAgent: `${PRODUCT_TOKEN}/${VERSION} (+https://github.com/vovaddk/svitlo-bot; unofficial outage notifier)`,
  productToken: PRODUCT_TOKEN,
});
const today = dayKeyOf(Date.now());

for (const provider of PROVIDERS) {
  for (const req of provider.requests()) {
    const ext = req.accept.includes("html") ? "html" : "json";
    const dir = join(FIXTURE_DIR, provider.id);
    const file = join(dir, `${req.key}-${today}.${ext}`);
    if (existsSync(file)) {
      console.log(`skip (exists) ${file}`);
      continue;
    }
    const outcome = await fetcher.fetch(req.url, req.accept);
    if (outcome.kind === "backoff") continue;
    mkdirSync(dir, { recursive: true });
    writeFileSync(file, outcome.body);
    console.log(`saved ${file}`);
  }
}
