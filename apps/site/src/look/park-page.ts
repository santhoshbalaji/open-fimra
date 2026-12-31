import { openParks, parkArchive, parkCounts, type Park, type ParkIndex, type ParkNumbers } from "../lib/fire-map/parks";
import { parkSlug } from "../lib/portal/place-key";
import { pageHref } from "../lib/pages";
import { areaPath, collect, displayPlace, pageAreas, type Areas } from "../lib/portal/areas";
import { element, link } from "../lib/portal/dom";
import { timeLabel } from "../lib/timestamps";
import { ask } from "./again";
import { drawBig, timeChoice } from "./draw";
import { saveParkButton } from "./my-places";
import { mapHref } from "./number-links";
import { parkChart, parkColumns, parkHistoryRows, showHistory } from "./park-history";
import { parkDetail, parkHref, parkNumber, otherLandWords, parksHref, zeroParkWords } from "./park-words";

type PageData = { park: Park; index: ParkIndex; numbers?: ParkNumbers };
export function parkBoard(board: HTMLElement, live?: PageData) {
  const part = <T extends HTMLElement = HTMLElement>(key: string) => board.querySelector<T>(`[data-${key}]`)!;
  let { park, index, numbers }: PageData = live ?? JSON.parse(board.dataset.parkData!);
  const back = part<HTMLAnchorElement>("back");
  const cutoff = part("cutoff");
  const next = part<HTMLAnchorElement>("park-next");
  const map = part<HTMLAnchorElement>("park-map");
  const chart = part("park-chart"), history = part("park-history");
  saveParkButton(part("park-save"), park);
  delete part("times-room").dataset.waiting;
  if (live) showHistory(history, parkColumns, parkHistoryRows(index, numbers, window => parkHref(park.slug, window, false)));
  function draw(window: string) {
    const [inside, around, other] = parkCounts(index, numbers, window);
    drawBig(part("park-inside"), parkNumber(inside));
    drawBig(part("park-around"), parkNumber(around));
    part("park-unit").textContent = `${inside === 1 ? "hotspot" : "hotspots"} inside ${park.name}`;
    part("park-empty").hidden = inside !== 0 || around !== 0;
    part("park-zero").textContent = zeroParkWords(index, window);
    next.hidden = window !== "24h";
    const otherLand = otherLandWords(other);
    part("park-other").hidden = !otherLand;
    part("park-other").textContent = otherLand;
    const monthCutoff = index.month_coverage[window];
    cutoff.textContent = monthCutoff ? `Data as of ${timeLabel(monthCutoff)}`
      : window === "24h" || window === "7d" ? `Data as of ${timeLabel(index.as_of)}`
      : window === "season" ? "This season so far" : "";
    back.href = parksHref(window);
    map.href = mapHref({ park: park.slug, window });
    if (numbers) parkChart(chart, index, numbers, window, `Inside ${park.name}`);
  }
  const control = timeChoice(board, time => draw(time.key), { ...parkArchive(index), remember: true, showUnavailable: true, show: draw });
  next.onclick = event => { event.preventDefault(); control.choose("7d"); part("times").querySelector<HTMLElement>("[aria-pressed=true]")?.focus(); };
  if (live || !board.dataset.parkBoard) return;
  void ask(board, "park", async () => {
    const areas = await pageAreas(board.dataset.parkBoard!);
    const catalogue = await openParks(areas.version);
    const fresh = catalogue?.find(park.slug);
    if (!fresh || !catalogue) return;
    if (numbers && fresh.file === park.file && catalogue.index.as_of === index.as_of) return board;
    const latest = await catalogue.read(fresh);
    // The immutable HTML is also usable with an older publication.
    if (catalogue.index.as_of >= index.as_of) {
      park = fresh;
      index = catalogue.index;
      numbers = latest;
      showHistory(history, parkColumns, parkHistoryRows(index, numbers, window => parkHref(park.slug, window)));
      control.setArchive(parkArchive(index));
    }
    return board;
  });
}

export async function openNewPark(board: HTMLElement) {
  const slug = new URLSearchParams(location.search).get("park");
  const loading = board.querySelector<HTMLElement>("[data-park-opening]")!;
  await ask(board, "park", async () => {
    loading.hidden = false;
    try {
      if (!parkSlug(slug) || !board.dataset.parkBoard) throw new Error("No park");
      const areas = await pageAreas(board.dataset.parkBoard);
      const catalogue = await openParks(areas.version);
      const park = catalogue?.find(slug);
      if (!park || !catalogue) throw new Error("No park");
      const numbers = await catalogue.read(park);
      document.title = `${park.name} forest fire map: satellite hotspots today | Open FIMRA`;
      const title = board.querySelector("h1")!;
      title.textContent = park.name;
      title.after(element("p", parkDetail(park, areas.index.states), "sub"));
      parkBoard(board, { park, index: catalogue.index, numbers });
      board.querySelector<HTMLElement>("[data-park-content]")!.hidden = false;
      void districtsAround(board, areas, park);
      return board;
    } finally {
      loading.hidden = true;
    }
  });
}

async function districtsAround(board: HTMLElement, areas: Areas, park: Park) {
  const states = areas.index.states.filter(state => park.states.includes(state.lgd_code));
  const found = await collect(states, async state => (await areas.districts(state).catch(() => []))
    .filter(item => park.districts.includes(item.lgd_code)).map(item => ({ ...item, state_lgd_code: state.lgd_code })));
  const local = found.flat().sort((a, b) => a.name.localeCompare(b.name, "en-IN"));
  if (!local.length) return;
  const section = board.querySelector<HTMLElement>("[data-park-districts]")!;
  section.hidden = false;
  section.querySelector("h2")!.textContent = `Districts around ${park.name}`;
  section.querySelector("ul")!.replaceChildren(...local.map(district => {
    const li = element("li");
    li.append(link(displayPlace(district.name), pageHref("places") + areaPath(district) + "/"));
    return li;
  }));
}
