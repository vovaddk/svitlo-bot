import { createHash } from "node:crypto";
import { transaction } from "./db/db.ts";
import type { Repo } from "./db/repo.ts";
import { diffSchedules } from "./domain/diff.ts";
import type { DaySchedule } from "./domain/model.ts";
import { checkPlausibility } from "./domain/plausibility.ts";
import type { FetchOutcome } from "./fetch/politeFetcher.ts";
import type { HealthMonitor } from "./health/monitor.ts";
import type { Logger } from "./logger.ts";
import { laterWins, type ParsedPart, type ProviderAdapter, type SourceRequest } from "./providers/types.ts";
import type { NotificationPlanner } from "./scheduler/service.ts";
import { dayKeyOf } from "./time/kyiv.ts";

export interface Fetcher {
  fetch(url: string, accept: string): Promise<FetchOutcome>;
}

export interface PollResult {
  providerId: string;
  /** Regions whose stored schedule was (re)written. */
  updatedRegions: string[];
  changes: number;
  notificationsQueued: number;
  skipped: boolean;
  error?: string;
}

export interface PollerDeps {
  repo: Repo;
  fetcher: Fetcher;
  health: HealthMonitor;
  planner: NotificationPlanner;
  logger: Logger;
  now?: () => number;
  /** Fixture mode uses this to move recorded dates onto "today". */
  transformDays?: (days: DaySchedule[], nowMs: number, regionId: string) => DaySchedule[];
}

/**
 * One polling cycle for one provider:
 * fetch (politely) -> parse -> plausibility check -> diff against the stored
 * schedule -> persist -> queue change notifications -> re-plan reminder jobs.
 *
 * A region is updated all-or-nothing: if any of its requests fails, the
 * previous schedule stays in place and health monitoring takes over.
 */
export async function pollProvider(provider: ProviderAdapter, deps: PollerDeps): Promise<PollResult> {
  const now = deps.now ?? (() => Date.now());
  const result: PollResult = { providerId: provider.id, updatedRegions: [], changes: 0, notificationsQueued: 0, skipped: false };
  const requests: SourceRequest[] = [];
  const outcomes = new Map<string, FetchOutcome>();
  try {
    for (const req of provider.requests()) {
      const outcome = await deps.fetcher.fetch(req.url, req.accept);
      requests.push(req);
      outcomes.set(req.key, outcome);
      // Discovery (e.g. news list -> schedule posts) runs in the same cycle.
      if (outcome.kind !== "backoff" && provider.followUps) {
        for (const next of provider.followUps(req, outcome.body, { nowMs: now() })) {
          requests.push(next);
          outcomes.set(next.key, await deps.fetcher.fetch(next.url, next.accept));
        }
      }
    }
  } catch (e) {
    const msg = (e as Error).message;
    deps.health.recordFailure(provider.id, msg, /robots/i.test(msg));
    return { ...result, error: msg };
  }

  const kinds = [...outcomes.values()].map((o) => o.kind);
  if (kinds.includes("backoff")) return { ...result, skipped: true };

  // Skip parsing only if these exact bodies were already parsed *and stored*. A 304 or a
  // still-fresh cache entry is not enough: the previous attempt may have failed (parse error,
  // implausible data) or crashed before storing, and must be retried rather than reported OK.
  const bodiesHash = hashBodies(requests.map((r) => outcomes.get(r.key)));
  if (bodiesHash === deps.repo.getHealth(provider.id).acceptedHash) {
    if (!kinds.every((k) => k === "cached")) deps.health.recordSuccess(provider.id);
    return { ...result, skipped: true };
  }

  const nowMs = now();
  const warnings: string[] = [];
  const freshByRegion = new Map<string, DaySchedule[]>();
  try {
    const partsByRegion = new Map<string, ParsedPart[]>();
    for (const req of requests) {
      const outcome = outcomes.get(req.key);
      if (!outcome || outcome.kind === "backoff") continue;
      const parsed = provider.parse(req, outcome.body, { nowMs });
      warnings.push(...parsed.warnings);
      partsByRegion.set(req.regionId, [...(partsByRegion.get(req.regionId) ?? []), { request: req, days: parsed.days }]);
    }
    for (const [regionId, parts] of partsByRegion) {
      freshByRegion.set(regionId, provider.combine ? provider.combine(parts, { nowMs }) : laterWins(parts));
    }
  } catch (e) {
    const msg = `parse error: ${(e as Error).message}`;
    deps.health.recordFailure(provider.id, msg, true);
    return { ...result, error: msg };
  }

  const today = dayKeyOf(nowMs);
  const problems: string[] = [];
  for (const [regionId, rawDays] of freshByRegion) {
    const fresh = deps.transformDays ? deps.transformDays(rawDays, nowMs, regionId) : rawDays;
    const stored = deps.repo.getSchedule(regionId);
    const report = checkPlausibility(fresh, stored, nowMs);
    warnings.push(...report.warnings.map((w) => `${regionId}: ${w}`));
    if (report.errors.length > 0) {
      problems.push(...report.errors.map((err) => `${regionId}: ${err}`));
      continue;
    }

    const { changes, merged } = diffSchedules(stored, fresh, nowMs);
    // Storing, queueing change messages and re-planning happen atomically: a crash in between
    // must not leave a stored schedule whose change notifications were never queued.
    transaction(deps.repo.db, () => {
      deps.repo.replaceSchedule(regionId, merged, today, nowMs);
      // The very first load of a region is not "news" for anybody.
      if (stored.length > 0) result.notificationsQueued += deps.planner.enqueueChanges(regionId, changes);
      deps.planner.syncRegion(regionId);
    });
    result.updatedRegions.push(regionId);
    result.changes += changes.length;
    if (changes.length > 0) deps.logger.info(`${regionId}: ${changes.length} group/day change(s)`);
  }

  if (problems.length > 0) {
    const msg = `implausible data: ${problems.join("; ")}`;
    deps.health.recordFailure(provider.id, msg, true);
    return { ...result, error: msg };
  }
  deps.health.recordSuccess(provider.id, warnings, bodiesHash);
  return result;
}

function hashBodies(outcomes: readonly (FetchOutcome | undefined)[]): string {
  const h = createHash("sha1");
  for (const o of outcomes) h.update(o && "body" in o ? o.body : "\u0000missing").update("\u0000");
  return h.digest("hex");
}
