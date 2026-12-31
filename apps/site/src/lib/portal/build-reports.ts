import { displayPlace } from "./areas";
import { buildNational, placeRoutes } from "./build-places";
import { dailySeries } from "./charts";
import { weeklyReports } from "./weekly-reports";

let reports: ReturnType<typeof readReports> | undefined;

export function buildReports(site?: URL) {
  return reports ??= readReports(site);
}

async function readReports(site?: URL) {
  const built = await buildNational(site);
  if (!built) return [];
  const { areas, india } = built;
  const routes = await placeRoutes(site);
  const states: Parameters<typeof weeklyReports>[2] = [], districts: typeof states = [];
  for (const { path, state, district, facts } of routes) {
    const place = { path, name: displayPlace((district ?? state).name), days: facts.days };
    (district ? districts : states).push(place);
  }
  return weeklyReports(areas.index.as_of, dailySeries(india, areas), states, districts);
}
