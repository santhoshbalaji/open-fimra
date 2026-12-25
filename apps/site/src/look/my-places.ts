import { collect, displayPlace, type Areas, type Place, type Summary } from "../lib/portal/areas";
import { placeByCode } from "../lib/portal/find-place";

const key = "fimra-my-places";
const most = 20;

/** Read the codes of the places kept in this browser. They never leave it. */
export function savedCodes() {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(key) ?? "[]");
    return Array.isArray(saved) ? saved.filter(code => typeof code === "string" && /^[1-9]\d{0,9}$/.test(code)).slice(0, most) : [];
  } catch {
    return null;
  }
}

export const myPlaces = () => savedCodes() ?? [];

/** Find the kept places in the published data. A place that is no longer there is left out. */
export async function readMine(areas: Areas): Promise<{ place: Place; summary: Summary }[]> {
  const found = await collect(myPlaces(), async code => {
    const place = await placeByCode(areas, code);
    return place && { place, summary: await areas.summary(place) };
  });
  return found.filter(item => item !== undefined);
}

/** Offer to keep a place, or to remove it again. */
export function saveButton(button: HTMLButtonElement, place: Place | undefined, status?: HTMLElement) {
  if (status) status.hidden = true;
  button.hidden = !place;
  if (!place) return;
  const { lgd_code: code } = place;
  const label = button.querySelector("span") ?? button;
  const say = (words: string) => {
    const line = status ?? label;
    line.textContent = words;
    line.hidden = false;
  };
  const show = () => {
    const saved = myPlaces().includes(code);
    if (status) {
      label.textContent = saved ? "Saved" : "Save place";
      button.setAttribute("aria-pressed", String(saved));
      button.setAttribute("aria-label", `${label.textContent}: ${displayPlace(place.name)}${saved ? ". Remove from My places" : ""}`);
    } else {
      label.textContent = saved ? "Remove from My places" : "Save to My places";
      button.setAttribute("aria-label", `${label.textContent}: ${displayPlace(place.name)}`);
    }
  };
  button.onclick = () => {
    const saved = myPlaces();
    if (!saved.includes(code) && saved.length >= most) {
      say(`You can save ${most} places. Remove one first.`);
      return;
    }
    try {
      localStorage.setItem(key, JSON.stringify(saved.includes(code) ? saved.filter(item => item !== code) : [code, ...saved]));
      if (status) status.hidden = true;
      show();
    } catch {
      say("This browser does not allow saving.");
    }
  };
  show();
}
