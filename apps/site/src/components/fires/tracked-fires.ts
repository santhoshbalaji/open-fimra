import { statusPill } from "../ui/icons";
import { patientFetch } from "../../lib/fire-map/patience";
import { eventPointerUrl, objectFilename } from "../../lib/fire-map/publication";
import { firePageHref, firePageTitle } from "../../lib/pages";
import { formatCount } from "../../lib/numbers";
import { timeLabel } from "../../lib/timestamps";
import { displayPlace, type Place } from "../../lib/portal/areas";
import { loadPanel } from "../../lib/portal/panels";

export interface TrackedFire {
  id: string;
  tier: "tracked" | "large";
  last_seen: string;
  state_name?: string;
  district_name?: string;
  state_lgd_code?: number;
  district_lgd_code?: number;
  viirs_count?: number | null;
}

type Catalogue = { schema_version: number; items: TrackedFire[]; truncated: boolean };

export async function trackedFires(setting: string, kind: "home" | "listing") {
  const pointer = eventPointerUrl(setting, location.href);
  async function read<T>(url: URL, cache: RequestCache = "default") {
    const response = await patientFetch(url.href, { cache });
    if (!response.ok) throw new Error("Fire catalogue request failed");
    return await response.json() as T;
  }
  const { events } = await read<{ events?: { schema_version: number; home?: string; listing?: string } }>(pointer, "no-cache");
  const path = kind === "home" ? events?.home ?? events?.listing : events?.listing;
  if (!path || events?.schema_version !== 1 ||
      !["listing.json", "home.json"].includes(objectFilename(path) ?? "") &&
      !/^v\/[a-f0-9]{64}\/events\/(listing|home)\.json$/.test(path)) throw new Error("Invalid fire catalogue");
  const index = await read<Catalogue>(new URL(path, new URL("../", pointer)));
  if (index.schema_version !== 1 || !Array.isArray(index.items)) throw new Error("Invalid fire listing");
  return index.items.filter(item => /^IN-[0-9]{4}-[A-Z2-7]{26}$/.test(item.id) &&
    ["tracked", "large"].includes(item.tier) && Number.isFinite(Date.parse(item.last_seen)));
}

export async function showTrackedFires(board: HTMLElement, endpoint: string, options: { place?: Place; seasonStart?: string } = {}) {
  const { place, seasonStart } = options;
  const name = place && displayPlace(place.name);
  board.querySelector("[data-tracked-title]")!.textContent = name ? `Fires being tracked in ${name}` : "Fires being tracked";
  let nearby: TrackedFire[] = [];
  await loadPanel(board, "tracked", async content => {
    const items = await trackedFires(endpoint, place ? "listing" : "home");
    nearby = place ? items.filter(item =>
      String(place.state_lgd_code ? item.district_lgd_code : item.state_lgd_code) === place.lgd_code) : items;
    const rows = nearby.filter(item => !seasonStart || Date.parse(item.last_seen) >= Date.parse(seasonStart)).slice(0, place ? 5 : 3);
    const empty = content.querySelector<HTMLElement>("[data-tracked-empty]")!;
    empty.hidden = rows.length > 0;
    content.querySelector<HTMLElement>("[data-tracked-source]")!.hidden = !rows.length;
    empty.querySelector("p span")!.textContent = place
      ? `No recent tracked fires in the published listing for this ${place.state_lgd_code ? "district" : "state"} this season.`
      : "No recent tracked fires in the published listing.";
    const template = content.querySelector<HTMLTemplateElement>("[data-tracked-row]")!;
    content.querySelector("[data-tracked-list]")!.replaceChildren(...rows.map(item => {
      const row = template.content.firstElementChild!.cloneNode(true) as HTMLElement;
      row.querySelector("a")!.href = firePageHref(item.id);
      row.querySelector("[data-fire-heading]")!.textContent = item.district_name
        ? firePageTitle(displayPlace(item.district_name)) : "Fire page";
      row.querySelector("[data-fire-detail]")!.textContent =
        !place && item.state_name ? displayPlace(item.state_name) : item.id;
      const when = "Last seen " + timeLabel(item.last_seen);
      const count = item.viirs_count;
      row.querySelector("[data-fire-when]")!.textContent = typeof count === "number" && Number.isSafeInteger(count) && count >= 0
        ? `${formatCount(count)} ${count === 1 ? "hotspot" : "hotspots"} · ${when}` : when;
      row.querySelector("[data-fire-tier]")!.replaceWith(statusPill(item.tier === "large" ? "Large" : "Tracked"));
      return row;
    }));
  });
  return nearby;
}
