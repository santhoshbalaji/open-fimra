import type { EventSummary } from "../lib/dossier/data";
import { element } from "../lib/portal/dom";
import { fileLink } from "../lib/save-file";
import { timeLabel } from "../lib/timestamps";

const periods = ["before", "during", "after"] as const;
type Period = typeof periods[number];
type Kind = "natural" | "heat";
const names: Record<Period, string> = { before: "Before", during: "During", after: "After" };
const when: Record<Period, string> = { before: "Before the first sighting", during: "While satellites saw it", after: "After the last sighting" };
const file = /^[0-9a-f]{64}\.webp$/;

interface Crop { acquired_at: string; credit: string; pictures: Record<Kind, string> }
interface Manifest { schema_version: number; crops: Partial<Record<Period, Crop>> }

const usable = (crop?: Crop) => Boolean(crop && Number.isFinite(Date.parse(crop.acquired_at))
  && file.test(crop.pictures?.natural) && file.test(crop.pictures?.heat));

/** Show the area before, during and after a large fire, with a slider between two dates. */
export async function showPictures(part: HTMLElement, event: EventSummary, objectUrl: string) {
  const path = event.dossier?.optical_imagery;
  const get = <T extends HTMLElement>(name: string) => part.querySelector<T>(`[data-${name}]`)!;
  // Only fires that were seen in three passes or more get pictures.
  if (!path && (event.tier !== "large" || (event.pass_count_by_sensor.VIIRS ?? 0) < 3)) return;
  // A clear scene can still arrive for some weeks.
  const waiting = Date.now() - Date.parse(event.last_seen) <= 45 * 86_400_000;
  if (!path || !/^imagery\/[0-9a-f]{64}\.json$/.test(path)) {
    part.hidden = !waiting;
    get("comparison").hidden = true;
    get("no-picture").hidden = false;
    return;
  }
  const url = new URL(path, objectUrl);
  const response = await fetch(url, { credentials: "omit", signal: AbortSignal.timeout(12_000) });
  if (!response.ok) throw new Error("Satellite pictures unavailable");
  const manifest: Manifest = await response.json();
  if (manifest.schema_version !== 2) return;
  const crops = manifest.crops;
  const found = periods.filter(period => usable(crops[period]));
  if (!found.length) return;
  get("picture-preview").textContent = found.includes("before") && found.includes("after") ? "Before and after"
    : found.includes("before") && found.includes("during") ? "Before and during" : names[found[0]];

  if (!found.includes("after")) {
    get("no-picture").hidden = false;
    if (waiting) get("no-picture").firstChild!.textContent = "No clear picture after the last sighting yet.";
    else get("no-picture").textContent = "There is no clear picture after the last sighting.";
  }

  const frame = get("compare");
  const [older, newer] = [0, 1].map(() => {
    const image = element("img");
    image.width = 640;
    image.height = 448;
    image.decoding = "async";
    image.referrerPolicy = "no-referrer";
    image.addEventListener("error", () => { get("picture-status").textContent = "This picture could not load."; });
    return image;
  });
  const [left, right] = [element("span"), element("span")];
  const slider = get<HTMLInputElement>("slider");
  older.className = "is-older";
  frame.prepend(newer, older, left, right);
  slider.addEventListener("input", () => frame.style.setProperty("--at", `${slider.value}%`));

  let kind: Kind = "natural";
  let latest = found[found.length === 3 ? 1 : found.length - 1];
  const single = found.length === 1;
  function set(image: HTMLImageElement, tag: HTMLElement, period: Period) {
    const crop = crops[period]!;
    const date = timeLabel(crop.acquired_at);
    image.src = new URL(crop.pictures[kind], url).href;
    image.alt = `${when[period]}: satellite picture of the area, ${date}`;
    tag.textContent = `${names[period]} · ${date}`;
  }
  function draw() {
    get("picture-status").textContent = "";
    set(newer, right, latest);
    if (!single) set(older, left, found[0]);
    for (const button of part.querySelectorAll<HTMLButtonElement>("[data-kinds] button")) {
      button.setAttribute("aria-pressed", String(button.value === kind));
    }
    for (const button of get("periods").querySelectorAll("button")) {
      button.setAttribute("aria-pressed", String(button.value === latest));
    }
    get("heat-note").hidden = kind !== "heat";
    get("picture-credit").textContent = [...new Set([crops[found[0]]!.credit, crops[latest]!.credit])].join(" ");
  }
  older.hidden = left.hidden = slider.hidden = get("drag").hidden = single;
  frame.classList.toggle("is-single", single);
  get("kinds").onclick = event => {
    const button = (event.target as Element).closest("button");
    if (button) { kind = button.value as Kind; draw(); }
  };
  get("periods").hidden = found.length < 3;
  get("periods").onclick = event => {
    const button = (event.target as Element).closest("button");
    if (button) { latest = button.value as Period; draw(); }
  };
  get("picture-saved").textContent = "";
  get("picture-files").replaceChildren(fileLink("Picture details (JSON)", url.href, `fire-${event.id}-pictures.json`, get("picture-saved")));
  draw();
  part.hidden = false;
}
