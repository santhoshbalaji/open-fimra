import { formatCount } from "../lib/numbers.ts";
import { timeLabel } from "../lib/timestamps.ts";

export function placeSummary(name: string, asOf: string, recent: number, season: number) {
  return `Satellites saw ${formatCount(recent)} ${recent === 1 ? "hotspot" : "hotspots"} in forest or tree cover in ${name} in the 24 hours to ${timeLabel(asOf)}, and ${formatCount(season)} since 1 November.`;
}
