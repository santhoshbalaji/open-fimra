import { formatCount } from "../lib/numbers";
import { displayPlace, type Areas, type NationalSeason, type Period, type Place, type Summary } from "../lib/portal/areas";
import { dateLabel, orderedSeasons, seasonLabel } from "../lib/portal/charts";
import { plusDays } from "../lib/timestamps";
import { busyMonths, compareSeasons } from "./numbers";
import type { SeasonCounts } from "./draw";

export const firstDistricts = 6;
export const firstStates = 10;
export const districtIndexMinimum = 50;
export type DistrictCounts = Record<string, Record<Period, number>>;

export interface StateCounts { schema_version: number; as_of: string; periods: Period[]; rows: [Place, ...number[]][] }

export function checkedCount(value: number) {
  if (!Number.isSafeInteger(value) || value < 0) throw new Error("Invalid or missing hotspot count");
  return value;
}

export function periodFacts(summary: Summary, period: Period) {
  const values = summary.periods[period];
  const tree = checkedCount(values.map_detections);
  const count = formatCount(tree);
  return {
    tree, count, other: formatCount(checkedCount(values.all_land_detections - tree)),
    unit: `${tree === 1 ? "hotspot" : "hotspots"} in forest or tree cover`,
  };
}

export function seasonDates(areas: Areas, season: NationalSeason) {
  const from = dateLabel(season.coverage.start);
  const to = dateLabel(plusDays(areas.index.season_series_end_exclusive, -1));
  return `${from} to ${to} (IST)`;
}

export function matchedFacts({ national, bins }: SeasonCounts) {
  const days = checkedCount(national.coverage.comparison.matched_days);
  if (!days) return null;
  if (!bins.comparison) throw new Error("Missing matched season counts");
  const { viirs_map_detections: now, previous_viirs_map_detections: before } = bins.comparison;
  const comparison = compareSeasons(checkedCount(now), checkedCount(before));
  const { change } = comparison;
  const both = `${formatCount(now)} now and ${formatCount(before)} last season`;
  const satellites = national.coverage.comparison.satellites.join(" and ");
  const placeLead = change === null ? "" : change ? `${Math.abs(change)}% ${change < 0 ? "lower" : "higher"}` : "about the same";
  return {
    now, before, placeLead,
    placeTail: change === null ? `${formatCount(now)}, against ${formatCount(before)} on the same days last season.`
      : ` ${change ? "than" : "as"} the same days last season.`,
    placeSentence: `To compare fairly, we count only ${satellites} on the same ${days === 1 ? "day" : `${formatCount(days)} days`}: ${formatCount(now)} this season and ${formatCount(before)} last season.`,
    change: change === null ? `${formatCount(now)}, against ${formatCount(before)}`
      : change ? `${Math.abs(change)}% ${change < 0 ? "fewer" : "more"} hotspots` : "About the same",
    matched: `${change === null ? "On" : `${both}, on`} the same ${formatCount(days)} finished days, from ${satellites} only.`,
  };
}

export function completeSeasons(areas: Areas, seasons: NationalSeason[]) {
  return seasons.filter(({ start_year, coverage, monthly }) => start_year < areas.index.current_season &&
    !coverage.partial && coverage.complete_days_end_exclusive === coverage.end_exclusive &&
    monthly.length === 8 && monthly.every(([, values]) => values !== null));
}

const monthName = new Intl.DateTimeFormat("en-IN", { month: "long", timeZone: "UTC" });
// Safari writes "A, B, and C" for en-IN. The built page and every browser must use the same words.
const words = new Intl.ListFormat("en-GB");

function fullSeasonCounts(season: SeasonCounts, column: number) {
  if (season.bins.monthly.length !== 8) throw new Error("Missing months in the complete season");
  return season.bins.monthly.map(([, values], i) => {
    if (!values || season.bins.monthly[i][0] !== season.national.monthly[i][0]) {
      throw new Error("Missing month in the complete season");
    }
    return checkedCount(values[column]);
  });
}

export function seasonHistory(areas: Areas, seasons: NationalSeason[]) {
  const ordered = orderedSeasons(seasons);
  const [current] = ordered;
  if (!current || current.start_year !== areas.index.current_season) throw new Error("Missing current season");
  return { current, past: completeSeasons(areas, ordered), chart: ordered.slice(0, 3) };
}

export type SeasonHistory = ReturnType<typeof seasonHistory>;

export async function placeSeasonFacts(areas: Areas, place: Place, { current, past }: SeasonHistory) {
  const seasons = [current, ...past];
  const [first, ...full] = await Promise.all(seasons.map(async national => {
    const bins = await areas.areaSeason(place, national);
    if (bins.start_year !== national.start_year) throw new Error("Unexpected place season");
    return { national, bins };
  }));
  const column = areas.column("map_detections");
  const counts = full.map(season => fullSeasonCounts(season, column));
  const high = counts.length && busyMonths(counts);
  const span = words.format(past.map(season => seasonLabel(season.start_year)).reverse());
  const busiest = high ? full[0].bins.monthly.flatMap(([month], i) => high[i] ? [monthName.format(new Date(month + "-01T00:00:00Z"))] : []) : [];
  const usual = busiest.length
    ? `In the ${span} ${past.length === 1 ? "season" : "seasons"}, ${words.format(busiest)} ${busiest.length === 1 ? "was the busiest month" : "were the busiest months"}.`
    : counts.length ? `The ${span} ${past.length === 1 ? "season" : "seasons"} had too few hotspots to name the busiest months.`
      : "No complete earlier seasons are available.";
  return {
    seasons: [first, ...full],
    dates: seasonDates(areas, current), matched: matchedFacts(first), usual,
    lastCompleteCount: counts[0]?.reduce((sum, value) => sum + value, 0),
  };
}

export function placeSeasonText(season: ReturnType<typeof periodFacts>, history: Awaited<ReturnType<typeof placeSeasonFacts>>) {
  const match = history.matched?.placeSentence ?? "There are no finished days to compare with last season yet.";
  const meaning = !season.tree ? "This does not rule out fire." : `${season.tree === 1 ? "It is a possible fire" : "They are possible fires"}, not confirmed.`;
  return `From ${history.dates}, satellites saw ${season.tree ? season.count : "no"} ${season.unit}. ${meaning} ${match} ${history.usual}`;
}

export function seasonDistrictLinks(ranked: ReturnType<typeof districtRanks>) {
  const places = ranked.filter(({ count }) => count > 0).slice(0, 3);
  const names = places.map(({ place, count }) => `${displayPlace(place.name)} (${formatCount(count)})`);
  let next = 0;
  return words.formatToParts(names).map(({ type, value }) => ({ text: value, place: type === "element" ? places[next++].place : undefined }));
}

export const seasonDistrictLead = (places: number) =>
  places === 1 ? " The district with the most hotspots this season is " : " The districts with the most hotspots this season are ";

export function nationalFacts(areas: Areas, india: Summary, current: NationalSeason) {
  const count = periodFacts(india, "season_to_date");
  const matched = matchedFacts({ national: current, bins: current });
  return {
    ...count, dates: seasonDates(areas, current), matched,
    why: matched && matched.now < count.tree
      ? `This leaves out ${formatCount(count.tree - matched.now)} hotspots of other satellites and other days, so that both seasons are counted in the same way.` : "",
  };
}

export function districtRanks(summary: Summary, period: Period, districts: Place[]) {
  const byCode = new Map(districts.map(district => [district.lgd_code, district]));
  const ranked = summary.top_areas?.[period];
  if (!ranked && districts.length) throw new Error("Missing district rankings");
  return (ranked ?? []).slice(0, firstDistricts).map(([code, value]) => {
    const place = byCode.get(code);
    if (!place) throw new Error("Ranked district is missing from the directory");
    return { place, count: checkedCount(value) };
  });
}

/** Keep the published ranking first, then show the other districts in count order. */
export function allDistrictRanks(ranked: ReturnType<typeof districtRanks>, districts: Place[], counts: DistrictCounts, period: Period) {
  const shown = new Set(ranked.map(({ place }) => place.lgd_code));
  const others = districts.filter(place => !shown.has(place.lgd_code))
    .map(place => ({ place, count: checkedCount(counts[place.lgd_code]?.[period]) }))
    .sort((a, b) => b.count - a.count || displayPlace(a.place.name).localeCompare(displayPlace(b.place.name)));
  return [...ranked, ...others];
}

export function validateStates(counts: StateCounts | null, areas: Areas) {
  if (!counts || counts.schema_version !== 1 || counts.as_of !== areas.index.as_of ||
    counts.rows.length !== areas.index.states.length || new Set(counts.rows.map(([place]) => place.lgd_code)).size !== counts.rows.length ||
    areas.index.states.some(place => !counts.rows.some(([row]) => place.url === row.url))) {
    throw new Error("Invalid state directory");
  }
  return counts;
}

export function statePeriodCount(counts: StateCounts, period: Period, values: readonly number[]) {
  return checkedCount(values[counts.periods.indexOf(period)]);
}

export function rankStates<T extends number | null>(counts: StateCounts, national: number, countFor: (place: Place, values: number[]) => T) {
  const rows = counts.rows.map(([place, ...values]) => ({ place, count: countFor(place, values) }))
    .sort((a, b) => (b.count ?? -1) - (a.count ?? -1) || displayPlace(a.place.name).localeCompare(displayPlace(b.place.name)));
  return {
    rows, most: Math.max(1, rows[0]?.count ?? 0),
    unknown: national - rows.reduce((sum, { count }) => sum + (count ?? 0), 0),
  };
}
