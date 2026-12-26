import type { EventSummary } from "../lib/dossier/data";
import type { PassRow } from "../lib/dossier/passes";
import { formatCount } from "../lib/numbers.ts";
import { clockTime, dayName, isCoarse, joinWords, laterPasses, satelliteOf, type Later } from "./passes-time.ts";

const day = 24 * 60 * 60_000;
/** The tracker looks at later passes for seven days after the last sighting. */
export const followUp = 7 * day;

const fullDay = new Intl.DateTimeFormat("en-IN", { timeZone: "Asia/Kolkata", dateStyle: "medium" });
const at = (date: string) => Date.parse(date);
const passesOf = (count: number) => `${formatCount(count)} ${count === 1 ? "pass" : "passes"}`;
const laterOf = (count: number) => `${formatCount(count)} later ${count === 1 ? "pass" : "passes"}`;
const sentences = (...parts: (string | false | 0 | undefined)[]) => parts.filter(Boolean).join(" ");

/** The day and time in India. An older fire needs its year. */
export const stamp = (date: string, year = false) => `${year ? fullDay.format(at(date)) : dayName(date)}, ${clockTime(date)}`;

/** The times of some passes, oldest first. A few on one day are named one by one. */
function when(passes: readonly Later[]) {
  const dates = passes.map(pass => pass.date), days = new Set(dates.map(dayName));
  if (dates.length === 1) return `${stamp(dates[0])} IST`;
  if (days.size > 1 || dates.length > 4) return `${stamp(dates[0])} to ${days.size > 1 ? stamp(dates.at(-1)!) : clockTime(dates.at(-1)!)} IST`;
  // One night is only true for the hours between midnight and six.
  const night = dates.every(date => clockTime(date) < "06:00");
  return `${night ? "Overnight on " : ""}${dayName(dates[0])} · ${joinWords(dates.map(clockTime))} IST`;
}

export interface Newest {
  headline: string;
  detail: string;
  /** What is known about cloud, for all later passes together. */
  sky: string;
  /** The last heat that satellites joined to this fire, and any later heat near it or in a coarse pixel. */
  here: string;
  nearby?: string;
  coarse?: { date: string; satellite: string };
  /** Later passes with a time, oldest first. */
  later: Later[];
  /** False when the record counts more passes than it lists. */
  complete: boolean;
  /** Satellites are no longer checked for this fire. */
  ended: boolean;
}

/** Say what the newest satellite passes saw. Never more than the record can show. */
export function newestPasses(event: Pick<EventSummary, "last_seen" | "status" | "dossier">, passes: readonly PassRow[], cutoff: string): Newest {
  const coverage = event.dossier?.coverage, meteosat = event.dossier?.meteosat?.last_detected_at;
  const here = event.last_seen;
  const later = laterPasses(passes, coverage?.not_seen_passes, coverage?.beside_passes).filter(pass => at(pass.date) > at(here));
  const nearby = later.findLast(pass => pass.beside)?.date;
  const [coarse] = [...passes.filter(isCoarse).map(pass => ({ date: pass.date, satellite: satelliteOf(pass) })),
    ...(meteosat ? [{ date: meteosat, satellite: "Meteosat-9" }] : [])]
    .filter(({ date }) => at(date) > at(here)).sort((a, b) => at(b.date) - at(a.date));

  const none = later.filter(pass => !pass.beside);
  const counted = coverage?.delivered_no_detection ?? 0, missing = coverage?.missed_or_not_delivered ?? 0;
  const complete = counted <= (coverage?.not_seen_passes?.length ?? 0);
  const total = complete ? none.length : counted;
  const ended = at(cutoff) - at(here) > followUp;
  const lastHeat = Math.max(...[here, nearby, coarse?.date].flatMap(date => date ? [at(date)] : []));
  // Another satellite can pass at the same minute as the last heat. Its empty pass did not come later.
  const run = none.filter(pass => at(pass.date) > lastHeat);

  const gap = missing > 0 && `Data missing for ${passesOf(missing)}.`;
  const clouds = coverage?.sky_counts;
  const sky = !total ? "" : !clouds ? "Cloud cover is unknown." : sentences(
    clouds.cloudy > 0 && `Cloud may have hidden heat on ${passesOf(clouds.cloudy)}.`,
    clouds.clear > 0 && `${passesOf(clouds.clear)} had a clear view.`,
    clouds.unknown > 0 && `Cloud cover is unknown on ${passesOf(clouds.unknown)}.`);
  const result = { sky, here, nearby, coarse, later, complete, ended };

  if (ended) return { ...result, headline: `Last seen ${fullDay.format(at(here))}`, detail: sentences(
    !total && !nearby && !missing ? "Later pass details are unavailable." : "Follow-up ended after seven days.",
    total > 0 && `${laterOf(total)} saw no hotspot${none.length ? `, the newest on ${stamp(none.at(-1)!.date)} IST` : ""}.`,
    gap, "Check the map for newer heat.") };

  const heat = coarse && at(coarse.date) === lastHeat ? { headline: `Heat seen here on ${stamp(coarse.date)}`, note: `By ${coarse.satellite}, which has larger pixels.` }
    : nearby && at(nearby) === lastHeat ? { headline: `Heat seen nearby on ${stamp(nearby)}`, note: "It may be a different fire." }
    : { headline: `Heat seen here on ${stamp(here)}`, note: "" };

  // The record names no time for a missing pass, except when it is the latest one.
  if (event.status.key.startsWith("firePass.noData") || missing && !later.length && !total) {
    const last = run.length ? `no hotspot on ${stamp(run.at(-1)!.date)}` : heat.headline[0].toLowerCase() + heat.headline.slice(1);
    return { ...result, headline: "No data from the latest pass", detail: sentences(gap, `Newest result: ${last} IST.`) };
  }
  const placed = complete || none.length > 0;
  if (!run.length && placed) return { ...result, headline: heat.headline, detail: sentences(heat.note, "No later result yet.", gap) };
  if (!complete || missing) return { ...result, headline: `${laterOf(total)} saw no hotspot`, detail: sentences(
    `Since ${stamp(here)} IST.`, none.length > 0 && `The newest was on ${stamp(none.at(-1)!.date)}.`, gap) };
  return { ...result, headline: run.length === 1 ? "The last pass saw no hotspot" : `Last ${passesOf(run.length)} saw no hotspot`, detail: when(run) };
}
