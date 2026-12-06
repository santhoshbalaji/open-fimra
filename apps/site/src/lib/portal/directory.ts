import { formatCount } from "../numbers";
import { pageHref } from "../pages";
import { areaPath, collect, displayPlace, pageAreas, periods, placeHref, preparePlaceLinks, words,
  type Period, type Place, type Summary } from "./areas";
import { element, fillTableRows, link, table } from "./dom";
import { loadPanel, publishCutoff } from "./panels";

interface StateDirectory {
  schema_version: number;
  as_of: string;
  periods: Period[];
  rows: [Place, number, number, number][];
}
type RecordRow = { place: Place; counts: (number | undefined)[]; india?: boolean };
const labels = ["Place", "Last 24 h", "Last 7 days", "Season to date", "Share of 7 days"];
const pct = new Intl.NumberFormat("en-IN", { style: "percent", maximumFractionDigits: 1 });
const matches = (place: Place, terms: string[]) => terms.every(term =>
  /^\d+$/.test(term) ? place.lgd_code.startsWith(term) : words(place.name).some(word => word.startsWith(term)));
const countsFor = (summary: Summary | null) => periods.map(([key]) => summary?.periods[key].map_detections);

export function placesDirectory(board: HTMLElement, endpoint: string, stateSlug: string | null) {
  void loadPanel(board, "directory", async content => {
    const areas = await pageAreas(endpoint);
    const state = areas.index.states.find(place => place.slug === stateSlug);
    const [india, published, districts] = await Promise.all([
      areas.india(), state ? null : areas.version.stateDirectory<StateDirectory>(),
      state ? areas.districts(state) : null,
      preparePlaceLinks(),
    ]);
    if (published && (published.schema_version !== 1 || published.as_of !== areas.index.as_of ||
        published.periods.join(",") !== periods.map(([key]) => key).join(","))) {
      throw new Error("Invalid state directory");
    }
    const records: RecordRow[] = published ? published.rows.map(([place, ...counts]) => ({ place, counts }))
      : await collect(districts ?? areas.index.states, async place =>
        ({ place, counts: countsFor(await areas.summary(place).catch(() => null)) }));
    const summary: RecordRow = { india: true, place: { name: "India", lgd_code: "", slug: "", url: "" }, counts: countsFor(india) };
    const title = state ? `Districts in ${displayPlace(state.name)}` : "Places";
    board.querySelector("[data-page-title]")!.textContent = title;
    if (state) document.title = `${title} | Open FIMRA`;
    publishCutoff(board, areas.index.as_of);
    const search = content.querySelector<HTMLInputElement>("#directory-filter")!;
    const toggle = content.querySelector<HTMLInputElement>("[name=directory-active]")!;
    const message = content.querySelector<HTMLElement>("[data-directory-message]")!;
    const empty = content.querySelector<HTMLElement>("[data-directory-empty]")!;
    const results = content.querySelector<HTMLElement>("[data-directory-results]")!;
    const headers = labels.map(label => {
      const button = element("button", label, "directory-sort");
      button.type = "button";
      return button;
    });
    const numeric = [1, 2, 3, 4];
    const options = { stacked: "sortable", rowLinks: true } as const;
    const view = table(state ? "Tree-cover hotspot counts by district" : "Tree-cover hotspot counts by place", headers, [], numeric, options);
    results.replaceChildren(view);
    const body = view.querySelector("tbody")!;
    let column = 2;
    let ascending = false;
    let selected = records;
    let request = 0;
    function cells({ place, counts, india }: RecordRow) {
      const name = link(displayPlace(place.name), india ? pageHref("home") : placeHref(place));
      if (place.state_name && !state) name.append(element("small", displayPlace(place.state_name)));
      const share = element("span", "", "directory-share");
      const total = summary.counts[1];
      if (counts[1] !== undefined && total !== undefined && total > 0) {
        const value = counts[1] / total;
        share.textContent = pct.format(value);
        const bar = element("span", "", "share-track");
        bar.setAttribute("aria-hidden", "true");
        bar.style.setProperty("--share-fill", `${Math.min(100, 100 * value)}%`);
        share.prepend(bar);
      } else share.textContent = "—";
      return [name, ...counts.map(count => count === undefined ? "—" : formatCount(count)), share];
    }
    function render() {
      headers.forEach((header, i) => {
        if (i === column) header.parentElement!.setAttribute("aria-sort", ascending ? "ascending" : "descending");
        else header.parentElement!.removeAttribute("aria-sort");
      });
      const rows = selected.filter(row => !toggle.checked || row.counts.some(count => (count ?? 0) > 0)).sort((a, b) => {
        const names = displayPlace(a.place.name).localeCompare(displayPlace(b.place.name), "en-IN");
        if (column === 0) return ascending ? names : -names;
        const index = column === 4 ? 1 : column - 1;
        const one = a.counts[index], two = b.counts[index];
        if (one === undefined || two === undefined) return Number(one === undefined) - Number(two === undefined) || names;
        return (ascending ? one - two : two - one) || names;
      });
      fillTableRows(body, [summary, ...rows].map(cells), numeric, options);
      body.rows[0].dataset.india = "";
      empty.hidden = rows.length > 0;
    }
    async function update() {
      const revision = ++request;
      const terms = words(search.value);
      selected = terms.length ? records.filter(({ place }) => matches(place, terms)) : records;
      message.textContent = "";
      render();
      const first = terms.find(term => term.length >= 2 || /^\d$/.test(term));
      if (state) return;
      if (!first) {
        if (terms.length) message.textContent = "Enter at least two letters to search district names.";
        return;
      }
      message.textContent = "Searching districts…";
      try {
        const places = (await areas.shard(first.slice(0, 2))).filter(place => place.state_lgd_code && areaPath(place) && matches(place, terms));
        const found = await collect(places, async place => ({ place, counts: countsFor(await areas.summary(place).catch(() => null)) }));
        if (revision !== request) return;
        selected = [...selected, ...found];
        render();
        message.textContent = `${found.length} matching ${found.length === 1 ? "district" : "districts"}.`;
      } catch {
        if (revision === request) message.textContent = "Couldn’t search districts. Edit the search to try again.";
      }
    }
    let timer: ReturnType<typeof setTimeout>;
    search.addEventListener("input", () => {
      clearTimeout(timer);
      request++;
      timer = setTimeout(() => void update(), 160);
    });
    toggle.addEventListener("change", render);
    headers.forEach((button, index) => button.addEventListener("click", () => {
      ascending = index === column ? !ascending : index === 0;
      column = index;
      render();
    }));
    await update();
  });
}
