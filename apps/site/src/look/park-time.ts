import { isMonth, monthName } from "../lib/fire-map/months";
import { parkSeason, parkSeasons, parkSeasonWords, seasonKey, seasonName, type ParkIndex } from "../lib/fire-map/parks";
import { choice } from "./draw";
import { monthChoice, type ArchiveOptions } from "./month";
import { times } from "./times";

export function parkArchive(index: ParkIndex, requested?: string): ArchiveOptions {
  const seasons = parkSeasons(index).filter(year => year !== index.current_season).map(year => ({
    key: seasonKey(year), label: year === 2023 ? "2023–24 part season" : seasonName(year), words: year === 2023 ? "Feb–Jun 2024 · part season"
      : `Nov ${year}–Jun ${year + 1}${parkSeasonWords(index, year).endsWith("unavailable") ? " · some months unavailable" : ""}`,
  }));
  const months = Object.keys(index.month_coverage).filter(isMonth).sort().reverse().map(key => ({
    key, label: monthName(key) + (index.month_coverage[key] ? " so far" : ""),
  }));
  if (isMonth(requested) && !months.some(row => row.key === requested)) {
    months.unshift({ key: requested, label: `${monthName(requested)} · numbers unavailable` });
  }
  const year = parkSeason(requested);
  if (year && !seasons.some(row => row.key === requested)) {
    seasons.unshift({ key: requested!, label: seasonName(year), words: year === index.current_season ? parkSeasonWords(index, year) : `${seasonName(year)} · numbers unavailable` });
  }
  return { seasons, months };
}

export function parkTime(host: HTMLElement, index: ParkIndex, draw: (window: string) => void) {
  let current = index;
  const select = choice(host.querySelector<HTMLElement>("[data-times]")!, key => go(key));
  const picker = monthChoice(host, key => go(key ?? "24h"));
  function fill(next: ParkIndex) {
    current = next;
  }
  const update = () => {
    const requested = location.hash.slice(1);
    const archive = parkArchive(current, requested);
    const historic = [...archive.seasons!, ...archive.months!].some(({ key }) => key === requested);
    picker.fill(null, archive);
    const window = historic || times.some(item => item.key === requested) ? requested : "24h";
    select(historic ? "" : window);
    picker.show(historic ? window : undefined, requested);
    draw(window);
  };
  function go(window: string) {
    const url = new URL(location.href);
    url.hash = window === "24h" ? "" : window;
    if (url.href !== location.href) history.pushState(null, "", url);
    update();
  }
  addEventListener("hashchange", update);
  update();
  return { go, update, fill };
}
