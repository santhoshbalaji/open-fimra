import { briefsEnabled, publication, recurrenceEnabled } from "../fire-map/config";
import { openPublication } from "../fire-map/publication";
import { openBriefs, periodLabel } from "./briefs";
import { placeRoutes, type PlaceRoute } from "./build-places";

export interface BriefRoute { mode: string; title: string; place?: PlaceRoute }
export async function briefRoutes(site?: URL) {
  if (!briefsEnabled) return [];
  const routes: { params: { brief: string | undefined }; props: BriefRoute }[] = [
    { params: { brief: undefined }, props: { mode: "index", title: "Fire briefs" } },
    { params: { brief: "current" }, props: { mode: "current", title: "This week so far" } },
    { params: { brief: "season" }, props: { mode: "season", title: "Latest fire season" } },
  ];
  if (recurrenceEnabled) routes.push({
    params: { brief: "repeated-detections" },
    props: { mode: "priority", title: "Areas with repeated fire detections in past seasons" },
  });

  const canonical = site?.href || publication;
  if (!publication || !URL.canParse(publication, canonical)) return routes;
  const publisher = openPublication(publication, canonical, (url, init) =>
    fetch(url, { ...init, signal: AbortSignal.timeout(7_000) }));
  const [periods, places] = await Promise.allSettled([
    publisher.latest().then(snapshot => openBriefs(publisher.version(snapshot))),
    placeRoutes(site ?? (URL.canParse(canonical) ? new URL(canonical) : undefined)),
  ]);
  if (periods.status === "fulfilled" && periods.value) {
    const { index, periods: keys } = periods.value;
    // Keep next week's named route available before the weekly rebuild.
    const [, year, week] = /^(\d{4})-W(\d{2})$/.exec(index.current_week) ?? [];
    if (year && week) {
      const thursday = new Date(Date.UTC(Number(year), 0, 4));
      thursday.setUTCDate(4 - (thursday.getUTCDay() + 6) % 7 + 3 + Number(week) * 7);
      const nextYear = thursday.getUTCFullYear();
      const nextWeek = Math.ceil(((+thursday - Date.UTC(nextYear, 0, 1)) / 86_400_000 + 1) / 7);
      keys.push(`${nextYear}-W${String(nextWeek).padStart(2, "0")}`);
      keys.push(`season-${Number(index.latest_season.slice(7)) + 1}`);
    }
    for (const key of keys) routes.push({
      params: { brief: key }, props: { mode: key, title: periodLabel(key) },
    });
  }
  if (places.status === "fulfilled") for (const place of places.value) routes.push({
    params: { brief: "places/" + place.path },
    props: { mode: "area", title: (place.district ?? place.state).name, place },
  });
  return routes;
}
