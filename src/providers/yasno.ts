import { DateTime } from "luxon";
import { z } from "zod";
import type { DaySchedule, DayStatus, Interval, OutageKind, RegionInfo } from "../domain/model.ts";
import { GROUP_ID_RE } from "../domain/model.ts";
import { normalizeIntervals } from "../domain/normalize.ts";
import { KYIV_ZONE } from "../time/kyiv.ts";
import { ParseError, type ParsedDays, type ProviderAdapter, type SourceRequest } from "./types.ts";

/**
 * YASNO (energy supplier for Kyiv city) publishes planned outages as
 * public JSON used by its own website and app. One endpoint per region/DSO
 * returns every group with `today` and `tomorrow`, slot bounds in minutes.
 *
 *   GET https://app.yasno.ua/api/blackout-service/public/shutdowns/regions/{region}/dsos/{dso}/planned-outages
 *
 * Responses carry `ETag` and `Cache-Control: max-age=300`.
 */
const BASE = "https://app.yasno.ua/api/blackout-service/public/shutdowns";

const slotSchema = z.object({
  start: z.number().int().min(0).max(1440),
  end: z.number().int().min(0).max(1440),
  type: z.string(),
});
const daySchema = z.looseObject({
  slots: z.array(slotSchema),
  date: z.string(),
  status: z.string(),
});
const groupSchema = z.looseObject({
  today: daySchema.optional(),
  tomorrow: daySchema.optional(),
  updatedOn: z.string().optional(),
});
const responseSchema = z.record(z.string(), groupSchema);

const SLOT_TYPES: Record<string, OutageKind | null> = {
  NotPlanned: null,
  Definite: "definite",
  Possible: "possible",
};

const STATUSES: Record<string, DayStatus> = {
  ScheduleApplies: "schedule",
  WaitingForSchedule: "waiting",
  NoOutages: "no_outages",
  EmergencyShutdowns: "emergency",
};

interface YasnoRegion {
  info: RegionInfo;
  yasnoRegion: number;
  dso: number;
}

const range = (n: number, sub: number[]): string[] =>
  Array.from({ length: n }, (_, i) => sub.map((s) => `${i + 1}.${s}`)).flat();

const REGIONS: YasnoRegion[] = [
  {
    yasnoRegion: 25,
    dso: 902,
    info: {
      id: "kyiv",
      providerId: "yasno",
      name: { uk: "Київ (ДТЕК Київські електромережі)", en: "Kyiv (DTEK Kyiv Grids)" },
      defaultGroups: range(60, [1]),
    },
  },
];

export const yasnoProvider: ProviderAdapter = {
  id: "yasno",
  name: { uk: "YASNO", en: "YASNO" },
  sourcePage: "https://yasno.ua/",
  regions: REGIONS.map((r) => r.info),
  minPollMinutes: 5,

  requests(): SourceRequest[] {
    return REGIONS.map((r) => ({
      key: r.info.id,
      regionId: r.info.id,
      url: `${BASE}/regions/${r.yasnoRegion}/dsos/${r.dso}/planned-outages`,
      accept: "application/json",
    }));
  },

  parse(_request, body): ParsedDays {
    return parseYasno(body);
  },
};

export function parseYasno(body: string): ParsedDays {
  let json: unknown;
  try {
    json = JSON.parse(body);
  } catch {
    throw new ParseError("YASNO: response is not JSON");
  }
  const parsed = responseSchema.safeParse(json);
  if (!parsed.success) throw new ParseError(`YASNO: unexpected shape: ${parsed.error.issues[0]?.message ?? "?"}`);

  const warnings: string[] = [];
  const byDay = new Map<string, { statuses: Set<DayStatus>; groups: Record<string, Interval[]>; updatedOn?: string }>();

  for (const [groupId, group] of Object.entries(parsed.data)) {
    if (!GROUP_ID_RE.test(groupId)) throw new ParseError(`YASNO: unexpected group key "${groupId}"`);
    for (const dayData of [group.today, group.tomorrow]) {
      if (!dayData) continue;
      const date = DateTime.fromISO(dayData.date, { setZone: true }).setZone(KYIV_ZONE);
      if (!date.isValid) throw new ParseError(`YASNO: bad date "${dayData.date}"`);
      const day = date.toISODate() ?? "";
      const status = STATUSES[dayData.status];
      if (!status) throw new ParseError(`YASNO: unknown day status "${dayData.status}"`);

      const intervals: Interval[] = [];
      for (const slot of dayData.slots) {
        if (slot.end <= slot.start) throw new ParseError(`YASNO: empty slot ${slot.start}-${slot.end}`);
        let kind = SLOT_TYPES[slot.type];
        if (kind === undefined) {
          warnings.push(`YASNO: unknown slot type "${slot.type}", treated as possible outage`);
          kind = "possible";
        }
        if (kind) intervals.push({ start: slot.start, end: slot.end, kind });
      }

      const entry = byDay.get(day) ?? { statuses: new Set<DayStatus>(), groups: {} };
      entry.statuses.add(status);
      if (status === "schedule" || status === "emergency") entry.groups[groupId] = normalizeIntervals(intervals);
      if (group.updatedOn) entry.updatedOn = group.updatedOn;
      byDay.set(day, entry);
    }
  }

  const days: DaySchedule[] = [...byDay.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([day, e]) => ({
      day,
      status: combineStatuses(e.statuses),
      groups: e.groups,
      sourceUpdatedAt: e.updatedOn,
    }));
  return { days, warnings: [...new Set(warnings)] };
}

/** Groups of one region normally share a status; if not, the most actionable one wins. */
function combineStatuses(statuses: Set<DayStatus>): DayStatus {
  for (const s of ["emergency", "schedule", "no_outages", "waiting"] as const) {
    if (statuses.has(s)) return s;
  }
  return "waiting";
}
