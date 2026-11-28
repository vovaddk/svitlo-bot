import type { DaySchedule, LocalizedText, RegionInfo } from "../domain/model.ts";

/** One HTTP resource a provider needs. */
export interface SourceRequest {
  /** Stable key, unique within one polling cycle of the provider. */
  key: string;
  url: string;
  regionId: string;
  accept: string;
  /** Adapter-specific data carried from discovery to parsing (e.g. a post's publish time). */
  meta?: Record<string, string>;
}

export interface ParseContext {
  nowMs: number;
}

export interface ParsedDays {
  days: DaySchedule[];
  /** Non-fatal oddities (unknown slot types, etc.) to surface in health monitoring. */
  warnings: string[];
}

export interface ParsedPart {
  request: SourceRequest;
  days: DaySchedule[];
}

/**
 * A provider adapter turns one regional power company's public data into the
 * normalized model. Adapters are pure: fetching, caching and politeness are
 * handled by the fetcher, so parsers are fully testable against fixtures.
 */
export interface ProviderAdapter {
  id: string;
  name: LocalizedText;
  /** Human-facing page we cite as the source. */
  sourcePage: string;
  regions: RegionInfo[];
  /** Minimum polling interval this source tolerates, in minutes. */
  minPollMinutes: number;
  /** Entry-point requests made on every polling cycle. */
  requests(): SourceRequest[];
  /**
   * Optional discovery step: given an entry-point response (e.g. a list of news
   * posts), returns further requests to make in the same cycle (the relevant posts).
   */
  followUps?(request: SourceRequest, body: string, ctx: ParseContext): SourceRequest[];
  /** Parses one response body. Throws on layout changes it cannot understand. */
  parse(request: SourceRequest, body: string, ctx: ParseContext): ParsedDays;
  /**
   * Optional: combines the days parsed from all responses of one region, in
   * request order. The default lets a later response replace an earlier one
   * for the same day.
   */
  combine?(parts: readonly ParsedPart[], ctx: ParseContext): DaySchedule[];
}

export class ParseError extends Error {
  override name = "ParseError";
}

/** Default combine: later responses replace earlier ones day by day. */
export function laterWins(parts: readonly ParsedPart[]): DaySchedule[] {
  const byDay = new Map<string, DaySchedule>();
  for (const part of parts) for (const d of part.days) byDay.set(d.day, d);
  return [...byDay.values()].sort((a, b) => a.day.localeCompare(b.day));
}
