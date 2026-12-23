import { formatCount } from "../lib/numbers.ts";

const steps = [1, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10];

/** A round number at or above the largest count, with a short label for the top line of a chart. */
export function peakLabel(largest: number) {
  const base = 10 ** Math.floor(Math.log10(Math.max(1, largest)));
  const top = Math.ceil(steps.find(step => step * base >= largest)! * base);
  return { top, label: top >= 100_000 ? `${top / 100_000} lakh` : formatCount(top) };
}

/** Below 50 matched hotspots a percentage would exaggerate, so give both counts. */
export function compareSeasons(current: number, previous: number) {
  if (Math.min(current, previous) < 50) return { change: null, current, previous };
  return { change: Math.round((current / previous - 1) * 100) || 0, current, previous };
}

const compass = ["north", "north-east", "east", "south-east", "south", "south-west", "west", "north-west"];
/** Say a range of bearings in words, clockwise from the first. */
export function directions(start: number, span: number) {
  if (span >= 315) return "all directions";
  const [first, last] = [start, start + span].map(degrees => compass[Math.round(degrees / 45) % 8]);
  return first === last ? first : `${first} to ${last}`;
}
