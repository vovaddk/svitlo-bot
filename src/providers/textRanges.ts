import type { Interval } from "../domain/model.ts";
import { parseHhMm } from "../time/kyiv.ts";
import { ParseError } from "./types.ts";

const RANGE = /(\d{1,2}:\d{2})\s*[-–—]\s*(\d{1,2}:\d{2})/gu;

/** Extracts every "HH:MM-HH:MM" / "HH:MM – HH:MM" range from a line as definite outages. */
export function parseTimeRanges(text: string, context: string): Interval[] {
  const out: Interval[] = [];
  for (const m of text.matchAll(RANGE)) {
    const start = parseHhMm(m[1] ?? "");
    const end = parseHhMm(m[2] ?? "");
    if (end <= start) throw new ParseError(`${context}: inverted range "${m[0]}"`);
    out.push({ start, end, kind: "definite" });
  }
  return out;
}

/** Collapses whitespace; `\s` also covers the non-breaking spaces these sites use. */
export function squash(text: string): string {
  return text.replace(/\s+/gu, " ").trim();
}
