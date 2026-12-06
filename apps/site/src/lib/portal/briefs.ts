import type { PublishedVersion } from "../fire-map/publication";

export const periodKey = /^(?:\d{4}-W(?:0[1-9]|[1-4]\d|5[0-3])|season-\d{4})$/;
export const seasonLabel = (year: number) => `${year}–${year + 1}`;
export const periodLabel = (key: string) => key.startsWith("season-")
  ? `Fire season ${seasonLabel(Number(key.slice(7)))}` : `Week ${key}`;

export interface BriefIndex {
  schema_version: number;
  archive_start_utc: string;
  comparison_satellites: string[];
  current_week: string;
  latest_season: string;
  periods: Record<string, string>;
  repeated_detections: string | null;
}
type Counts = [detections: number, observedDays: number];
export interface BriefCounts {
  detections: number;
  observed_days: number;
  comparable: Counts;
  completed?: Counts;
  references: Record<string, Counts>;
  largest_events: { id: string; last_observed_day: string; tree_cover_count: number }[];
}
export interface Brief {
  start: string;
  end_exclusive: string;
  completed_end_exclusive: string;
  in_progress: boolean;
  completed_days: number;
  covered_days: number;
  references: { period: string; start: string; end_exclusive: string; season: number | null; covered_days: number }[];
  events_published: boolean;
  india: BriefCounts;
  states: Record<string, string>;
}
interface PriorityIndex {
  schema_version: number;
  seasons_used: number[];
  minimum_seasons: number;
  tree_cover_share_min_percent: number;
  districts: { name: string; state_name: string; lgd_code: string; state_lgd_code: string; seasons_with_detections: number }[];
}

export async function openBriefs(version: PublishedVersion) {
  if (!version.snapshot.briefs) return null;
  const file = version.object<BriefIndex>(version.snapshot.briefs, "briefs/index.json");
  const index = await file.read();
  if (index.schema_version !== 1 || !Object.hasOwn(index.periods, index.current_week) ||
      !Object.hasOwn(index.periods, index.latest_season)) throw new Error("Invalid brief index");
  const periods = Object.keys(index.periods).filter(key => periodKey.test(key)).sort().reverse();
  return {
    index, periods, href: file.href,
    period(key: string) {
      if (!periodKey.test(key) || !Object.hasOwn(index.periods, key)) return null;
      return version.object<Brief>(index.periods[key], `${key}.json`);
    },
    area(key: string, brief: Brief, stateCode: string) {
      if (!periodKey.test(key) || !/^\d+$/.test(stateCode) || !Object.hasOwn(brief.states, stateCode)) return null;
      return version.object<{ areas: Record<string, BriefCounts> }>(brief.states[stateCode], `${key}-state-${stateCode}.json`);
    },
    priority() {
      if (!index.repeated_detections) return null;
      return version.object<PriorityIndex>(index.repeated_detections, "repeated-detections.json");
    },
  };
}

export type OpenBriefs = NonNullable<Awaited<ReturnType<typeof openBriefs>>>;
