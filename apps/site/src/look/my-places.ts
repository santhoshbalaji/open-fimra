import { collect, displayPlace, type Areas, type Place, type Summary } from "../lib/portal/areas";
import { isPlaceKey, placeByCode, placeKey } from "../lib/portal/place-key";
import { parkSaveKey, savedParkSlug } from "../lib/portal/place-key";
import type { Park } from "../lib/fire-map/parks";
import { countAction } from "../lib/visit";

const key = "fimra-my-places";
const most = 20;

/** Read the keys of the places kept in this browser. They never leave it. */
export function savedCodes() {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(key) ?? "[]");
    return Array.isArray(saved) ? saved.filter((item): item is string => isPlaceKey(item) || (typeof item === "string" && Boolean(savedParkSlug(item)))).slice(0, most) : [];
  } catch {
    return null;
  }
}

export const myPlaces = () => savedCodes() ?? [];

/** Find the kept places in the published data. A place that is no longer there is left out. */
export async function readMine(areas: Areas): Promise<{ place: Place; summary: Summary }[]> {
  const found = await collect(myPlaces().filter(isPlaceKey), async code => {
    const place = await placeByCode(areas, code);
    return place && { place, summary: await areas.summary(place) };
  });
  return found.filter(item => item !== undefined);
}

/** Offer to keep a place, or to remove it again. */
export function saveButton(button: HTMLButtonElement, areas: Areas, place: Place | undefined, status?: HTMLElement) {
  if (status) status.hidden = true;
  button.hidden = !place;
  if (!place) return;
  const code = placeKey(place);
  // An older save has the code of the district alone. That still means this district, unless a state has the same code.
  const older = areas.index.states.some(state => state.lgd_code === place.lgd_code) ? code : place.lgd_code;
  bindSave(button, code, displayPlace(place.name), status, older);
}

export function saveParkButton(button: HTMLButtonElement, park: Park, status?: HTMLElement) {
  button.hidden = false;
  if (status) status.hidden = true;
  bindSave(button, parkSaveKey(park.slug), park.name, status);
}

function bindSave(button: HTMLButtonElement, code: string, name: string, status?: HTMLElement, older = code) {
  const isThis = (item: string) => item === code || item === older;
  const label = button.querySelector("span") ?? button;
  const say = (words: string) => {
    const line = status ?? label;
    line.textContent = words;
    line.hidden = false;
  };
  const show = () => {
    const saved = myPlaces().some(isThis);
    if (status) {
      label.textContent = saved ? "Saved" : "Save place";
      button.setAttribute("aria-pressed", String(saved));
      button.setAttribute("aria-label", `${label.textContent}: ${name}${saved ? ". Remove from My places" : ""}`);
    } else {
      label.textContent = saved ? "Remove from My places" : "Save to My places";
      button.setAttribute("aria-label", `${label.textContent}: ${name}`);
    }
  };
  button.onclick = () => {
    const saved = myPlaces(), others = saved.filter(item => !isThis(item));
    const kept = others.length < saved.length;
    if (!kept && saved.length >= most) {
      say(`You can save ${most} places. Remove one first.`);
      return;
    }
    try {
      localStorage.setItem(key, JSON.stringify(kept ? others : [code, ...saved]));
      if (!kept) countAction("Place saved");
      if (status) status.hidden = true;
      show();
    } catch {
      say("This browser does not allow saving.");
    }
  };
  show();
}
