import { largeMapHref } from "../../lib/pages";
import { monthName, type MonthFire, type MonthNumbers, type Months } from "../../lib/fire-map/months";
import { dossierEnabled } from "../../lib/fire-map/config";
import { formatCount } from "../../lib/numbers";
import { displayPlace, type Areas, type Place } from "../../lib/portal/areas";
import { element } from "../../lib/portal/dom";
import { placeKey } from "../../lib/portal/place-key";
import { shortTime } from "../../lib/timestamps";
import { choice, fillPlaces, fillRows, steps, type PlaceRow, type Row } from "../draw";
import { monthSpan, monthWords } from "../month";
import { fillMonth, fireRows, firesAtOnce } from "../month-numbers";
import { positionText } from "../position";
import { satelliteName } from "./day";
import { kmBetween, readNear, type Seen } from "./dots";
import type { Part } from "./panel";

/** A fire is wider than a dot, and its middle can lie beside the heat. */
const fireReach = 2;

/** The numbers and lists of a past month beside the map. */
export function monthPanel(part: Part, choose: (place: Place) => void) {
  const view = part("month-view"), body = part("month-body"), line = part("month-state"), again = part("month-retry"), more = part("month-more");
  let turn = 0, kind = "districts", all = false;
  let shown: { areas: Areas; months: Months; key: string; place?: Place; numbers: MonthNumbers } | undefined;
  const pick = choice(part("month-places"), value => { kind = value; all = false; void showPlaces(); });
  const fires = steps<MonthFire>(part("month-fires"), firesAtOnce, async rows => {
    const current = turn, named = await fireRows(shown!.areas, rows, shown!.place?.state_lgd_code ? "district" : "state").catch(() => []);
    if (current === turn) fillPlaces(part("month-fire-rows"), named, false);
  });

  async function showPlaces(focus = false) {
    const current = turn, { areas, months, key, place, numbers: { summary, districts } } = shown!;
    const section = part("month-list");
    section.hidden = Boolean(place?.state_lgd_code) || Boolean(place && !districts.length);
    part("month-places").hidden = Boolean(place);
    part("month-list-title").hidden = !place;
    if (section.hidden) return;
    pick(kind);
    const rows: { item: Place; count: number }[] = place
      ? (await areas.districts(place)).map(item => ({ item: { ...item, state_lgd_code: place.lgd_code }, count: districts.find(({ code }) => code === item.lgd_code)?.hotspots ?? 0 }))
      : kind === "states" ? areas.index.states.map(item => ({ item, count: summary.states.find(([code]) => code === item.lgd_code)?.[1] ?? 0 }))
      : summary.top_districts.map(([item, count]) => ({ item, count }));
    if (current !== turn || shown!.key !== key || shown!.months !== months) return;
    rows.sort((a, b) => b.count - a.count || a.item.name.localeCompare(b.item.name));
    const visible = all ? rows : rows.filter(({ count }) => count).slice(0, firesAtOnce);
    fillRows(part("month-rows"), visible.map(({ item, count }): Row => ({ label: displayPlace(item.name), count, choose: () => choose(item) })));
    part("month-rows").querySelectorAll("button").forEach((button, i) => {
      const { item, count } = visible[i];
      if (!place && item.state_lgd_code) button.querySelector("span")!.append(element("small", displayPlace(item.state_name ?? "")));
      const track = element("span", "", "track");
      button.querySelector("b")!.before(track);
      track.append(button.querySelector("i")!);
      button.querySelector("b")!.append(element("span", ` hotspot${count === 1 ? "" : "s"}`, "sr-only"));
    });
    more.hidden = all || rows.length <= visible.length;
    more.textContent = place ? `See all ${rows.length} districts` : kind === "districts" ? `See the top ${rows.length}` : `See all ${rows.length} states and territories`;
    if (focus) part("month-rows").querySelector("button")?.focus();
  }
  more.addEventListener("click", () => { all = true; void showPlaces(true); });

  return {
    hide() { turn++; view.hidden = true; },
    /** Show the month, and give back what the map needs. */
    async show(areas: Areas, months: Months, key: string, place?: Place): Promise<MonthNumbers | undefined> {
      const current = ++turn;
      view.hidden = false;
      again.hidden = true;
      // The numbers of another place or month must not stay. Newer data for the same view can take their place.
      body.hidden = shown?.key !== key || (shown.place && placeKey(shown.place)) !== (place && placeKey(place));
      line.hidden = !body.hidden;
      line.textContent = "Loading the month…";
      again.onclick = () => void this.show(areas, months, key, place);
      try {
        const numbers = await months.numbers(key, place);
        if (current !== turn) return;
        if (body.hidden) all = false;
        shown = { areas, months, key, place, numbers };
        await Promise.all([fillMonth(part, months, key, numbers), showPlaces()]);
        if (current !== turn) return;
        part("month-span").textContent = monthSpan(numbers.summary);
        const large = part<HTMLAnchorElement>("month-large"), words = monthWords(months, key);
        large.hidden = !dossierEnabled || !numbers.largeFires || Boolean(place);
        large.href = largeMapHref(key);
        large.querySelector("b")!.textContent = formatCount(numbers.largeFires);
        part("month-fires").hidden = !dossierEnabled || !place;
        part("month-fires-note").textContent = numbers.fires.length ? `Last seen in ${words}, the biggest first. The number is all hotspots of that fire.`
          : `None last seen in ${words}. A low number never means there was no fire.`;
        fires(numbers.fires);
        body.hidden = false;
        line.hidden = true;
        part("status").textContent = `${place ? displayPlace(place.name) : "India"}: ${formatCount(numbers.hotspots)} ${part("month-unit").textContent}, ${words}`;
        return numbers;
      } catch {
        if (current !== turn) return;
        body.hidden = true;
        line.hidden = false;
        line.textContent = "Couldn’t load this month.";
        part("status").textContent = line.textContent;
        again.hidden = false;
      }
    },
  };
}

export interface Spot { at: [lng: number, lat: number]; km: number; /** Fires whose marks the press can mean. */ fires: readonly string[]; state?: string }
/** List the hotspots and the large fires behind one press. */
export function spotPanel(part: Part) {
  let turn = 0;
  const heat = steps<Seen>(part("spot-heat"), firesAtOnce, rows => {
    part("spot-rows").replaceChildren(...rows.map(({ time, satellite, at }) => {
      const item = element("li"), row = element("div"), name = element("span", `${shortTime(new Date(time))} IST`);
      name.append(element("small", [satelliteName(satellite), positionText(at)].filter(Boolean).join(" · ")));
      row.append(name);
      item.append(row);
      return item;
    }));
  });
  const list = part("spot-fires").querySelector<HTMLElement>("[data-rows]")!;
  const fires = steps<PlaceRow>(part("spot-fires"), firesAtOnce, rows => fillPlaces(list, rows, false));
  return {
    async show(areas: Areas, months: Months, keys: readonly string[], season: boolean, { at, km, fires: pressed, state }: Spot) {
      const current = ++turn, line = part("spot-state");
      const near = km < 1 ? `${Math.round(km * 10) * 100} m` : `${km.toFixed(km < 10 ? 1 : 0)} km`;
      part("spot-where").textContent = `${season ? "Since 1 Nov" : monthWords(months, keys[0])} · within ${near} of ${positionText(at)}`;
      part("spot-fires").hidden = part("spot-heat").hidden = true;
      line.hidden = false;
      line.textContent = "Loading what is here…";
      try {
        const [seen, known] = await Promise.all([readNear(months, keys, at, km),
          dossierEnabled && state ? Promise.all(keys.map(key => months.fires(key, state))).then(lists => lists.flat()) : []]);
        if (current !== turn) return;
        const found = [...new Map(known.filter(fire => pressed.includes(fire.id) || kmBetween(at, fire.at) <= Math.max(km, fireReach))
          .map(fire => [fire.id, fire])).values()];
        const rows = await fireRows(areas, found).catch(() => []);
        if (current !== turn) return;
        part("spot-fires").hidden = !rows.length;
        part("spot-fires").querySelector("h2")!.textContent = `${formatCount(rows.length)} large possible fire${rows.length === 1 ? "" : "s"} here`;
        fires(rows);
        part("spot-heat").hidden = !seen.length;
        part("spot-heat").querySelector("h2")!.textContent = `${formatCount(seen.length)} hotspot${seen.length === 1 ? "" : "s"} here`;
        heat(seen);
        line.hidden = rows.length + seen.length > 0;
        line.textContent = `No hotspots here ${season ? "since 1 Nov" : `in ${monthName(keys[0])}`}. This does not rule out fire.`;
        part("status").textContent = rows.length + seen.length ? `${part("spot-heat").querySelector("h2")!.textContent}, ${rows.length} large possible fires` : line.textContent;
      } catch {
        if (current === turn) line.textContent = "Couldn’t load what is here. Press the map to try again.";
      }
    },
    hide() { turn++; },
  };
}
