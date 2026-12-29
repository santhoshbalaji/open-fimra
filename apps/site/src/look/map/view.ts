import type { Position } from "geojson";
import type { FireGroup } from "../../lib/fire-map/publication";
import { formatCount } from "../../lib/numbers";
import { displayPlace, type Place } from "../../lib/portal/areas";
import type { Time } from "../times";

export type Bounds = [west: number, south: number, east: number, north: number];
export interface Labels {
  states: [code: number, name: string, lng: number, lat: number][];
  districts: [code: number, name: string, lng: number, lat: number, state: number][];
}
type MapGroup = Pick<FireGroup, "id" | "lon" | "lat" | "state_lgd_code" | "district_lgd_code" | "steady" | "day" | "outline">;
export interface Mark { group: MapGroup; count: number; age: 0 | 1 | 2 | 3 }
export const india: Bounds = [68, 6.5, 97.5, 37.2];
/** From here on, a group shows as an outline with its hotspots inside. */
export const closeZoom = 9.6;
// Level 8 cells are about six CSS pixels wide here across India.
export const fineCellZoom = 9.1;
/** The outline for the chosen time. A day seen only by a coarse sensor has none. */
export const outlineFor = (group: MapGroup, day: boolean) => day && group.day?.lon !== undefined ? group.day.outline : group.outline;
export const shortName = (name: string) => displayPlace(name).replace(" and ", " & ");

export function boundsOf(points: readonly Position[]): Bounds {
  const box: Bounds = [Infinity, Infinity, -Infinity, -Infinity];
  for (const [x, y] of points) {
    box[0] = Math.min(box[0], x);
    box[1] = Math.min(box[1], y);
    box[2] = Math.max(box[2], x);
    box[3] = Math.max(box[3], y);
  }
  return box;
}

/** Leave ground around the points, so the picture shows where they are. */
export function roomAround(points: readonly Position[], least = .012): Bounds {
  const [west, south, east, north] = boundsOf(points);
  const around = Math.max(least, (east - west) * .8);
  return [west - around, south - around, east + around, north + around];
}

export function ageAt(cutoff: number, date: string) {
  const hours = (cutoff - Date.parse(date)) / 3_600_000;
  return hours < 24 ? 0 : hours < 72 ? 1 : 2;
}

export const inArea = (group: FireGroup, area: Place) =>
  (area.state_lgd_code ? group.district_lgd_code : group.state_lgd_code) === area.lgd_code;

/** Say how many of the counted hotspots are steady heat. The season has no groups, so it has no line. */
export function showSteady(line: HTMLElement, groups: readonly FireGroup[], time: Time, total: number, area?: Place) {
  const steady = time.key === "season" ? 0 : groups.filter(group => group.steady && (!area || inArea(group, area)))
    .reduce((sum, group) => sum + (time.key === "24h" ? group.day?.hotspots ?? 0 : group.hotspots), 0);
  // A group on a border counts in one place, so it can hold more hotspots than the place does.
  line.textContent = `${formatCount(Math.min(steady, total))} of these ${steady === 1 ? "is" : "are"} steady heat, which may be an industrial site.`;
  line.hidden = !steady || !total;
}

/** One entry of the key under a map. */
export function keyItem(kind: string, label: string) {
  const item = document.createElement("span");
  const dot = document.createElement("i");
  dot.className = kind;
  item.append(dot, label);
  return item;
}

/** Open and close a panel over the map with its button. Escape or a tap outside closes it.
 * On a small screen a dialog is a sheet, and nothing behind it can be reached. */
export function popup(panel: HTMLElement, opener: HTMLElement, small?: MediaQueryList) {
  const dialog = panel instanceof HTMLDialogElement ? panel : undefined;
  function show(open: boolean) {
    panel.hidden = !open;
    if (!open) dialog?.close();
    else if (small?.matches) dialog?.showModal();
    else dialog?.show();
    opener.setAttribute("aria-expanded", String(open));
  }
  function close(back = false) {
    if (panel.hidden) return;
    show(false);
    if (back) opener.focus();
  }
  opener.addEventListener("click", () => show(panel.hidden));
  document.addEventListener("keydown", event => { if (event.key === "Escape") close(true); });
  document.addEventListener("pointerdown", event => {
    const target = event.target as Node;
    // A tap on the backdrop of a sheet counts as a tap on the sheet itself.
    const outside = target === panel && event.clientY < panel.getBoundingClientRect().top;
    if (outside || !panel.contains(target) && !opener.contains(target)) close();
  });
  // Android closes a dialog with its back button.
  dialog?.addEventListener("close", () => { if (!panel.hidden) close(true); });
  return close;
}

/** Put a small card beside the pointer, inside the map. */
export function placeCard(card: HTMLElement, stage: HTMLElement, x: number, y: number) {
  card.hidden = false;
  card.style.translate = `${Math.min(x + 14, stage.clientWidth - card.offsetWidth - 8)}px ${Math.max(8, y - card.offsetHeight - 10)}px`;
}
