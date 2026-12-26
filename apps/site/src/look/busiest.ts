import { collect, displayPlace, type Areas, type NationalSeason, type Place } from "../lib/portal/areas";
import { istDate } from "../lib/portal/charts";
import { ask } from "./again";
import { choice } from "./draw";
import { openPicture } from "./map/picture";
import { india } from "./map/view";
import { busyMonths } from "./numbers";

const monthName = new Intl.DateTimeFormat("en-IN", { month: "long", timeZone: "UTC" });
const namesOf = (places: readonly Place[]) => places.map(({ name }) => displayPlace(name)).sort((a, b) => a.localeCompare(b));

/** Show the months in which each state had many of its hotspots, from complete past seasons only. */
export function showBusiest(section: HTMLElement, areas: Areas, seasons: readonly NationalSeason[]) {
  const past = seasons.filter(({ coverage, monthly }) => !coverage.partial && monthly.every(([, values]) => values));
  section.hidden = !past.length;
  if (!past.length) return;
  const part = (name: string) => section.querySelector<HTMLElement>(`[data-${name}]`)!;
  part("past").textContent = past.length === 1 ? "one past season" : `${["two", "three", "four"][past.length - 2] ?? past.length} past seasons`;
  const column = areas.column("all_land_detections");
  const { states, as_of } = areas.index;

  async function start() {
    const counts = await collect(states.flatMap(place => past.map(season => ({ place, season }))), async ({ place, season }) =>
      (await areas.areaSeason(place, season)).monthly.map(([, values]) => values?.[column] ?? 0));
    const rows = states.map((place, i) => ({ place, busy: busyMonths(counts.slice(i * past.length, (i + 1) * past.length)) }));
    const tooFew = namesOf(rows.filter(({ busy }) => !busy).map(({ place }) => place));
    if (tooFew.length) part("too-few").textContent = `Too few hotspots to say for ${new Intl.ListFormat("en-IN").format(tooFew)}. `;

    let chosen: Place[] = [];
    let picture: ReturnType<typeof openPicture> | undefined;
    function show(month: number) {
      chosen = rows.filter(({ busy }) => busy?.[month]).map(({ place }) => place);
      part("month-name").textContent = monthName.format(new Date(past[0].monthly[month][0] + "-01T00:00:00Z"));
      part("month-count").textContent = `A high month for ${chosen.length > 1 ? `${chosen.length} states and territories`
        : chosen.length ? "1 state or territory" : "no state"}`;
      part("month-states").textContent = namesOf(chosen).join(", ");
      void picture?.ground().catch(() => { /* The earlier picture stays, and the names are right. */ });
    }
    const now = istDate(Date.parse(as_of)).slice(5, 7);
    const first = Math.max(0, past[0].monthly.findIndex(([month]) => month.endsWith("-" + now)));
    choice(part("month"), month => show(Number(month)))(String(first));
    show(first);
    picture = openPicture(part("picture-frame"), { files: await areas.version.indiaMap(), bounds: india,
      states: () => new Set(chosen.map(({ lgd_code }) => Number(lgd_code))) });
    await picture.ready;
  }

  // The counts and the map are far down the page, so load them only for readers who get there.
  const near = new IntersectionObserver(entries => {
    if (!entries.some(entry => entry.isIntersecting)) return;
    near.disconnect();
    void ask(section, "busiest", async () => {
      try { await start(); } catch (error) {
        // Without the picture, the names still say it all.
        if (part("month-states").textContent) return;
        part("month-name").textContent = "";
        throw error;
      }
    });
  }, { rootMargin: "400px" });
  near.observe(section);
}
