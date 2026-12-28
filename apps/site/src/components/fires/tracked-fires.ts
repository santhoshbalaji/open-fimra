import { patientFetch } from "../../lib/fire-map/patience";
import { eventPointerUrl, objectFilename } from "../../lib/fire-map/publication";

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

export async function trackedFires(setting: string) {
  const pointer = eventPointerUrl(setting, location.href);
  async function read<T>(url: URL, cache: RequestCache = "default") {
    const response = await patientFetch(url.href, { cache });
    if (!response.ok) throw new Error("Fire catalogue request failed");
    return await response.json() as T;
  }
  const { events } = await read<{ events?: { schema_version: number; listing?: string } }>(pointer, "no-cache");
  const path = events?.listing;
  if (!path || events?.schema_version !== 1 ||
      !["listing.json", "home.json"].includes(objectFilename(path) ?? "") &&
      !/^v\/[a-f0-9]{64}\/events\/(listing|home)\.json$/.test(path)) throw new Error("Invalid fire catalogue");
  const index = await read<Catalogue>(new URL(path, new URL("../", pointer)));
  if (index.schema_version !== 1 || !Array.isArray(index.items)) throw new Error("Invalid fire listing");
  return index.items.filter(item => /^IN-[0-9]{4}-[A-Z2-7]{26}$/.test(item.id) &&
    ["tracked", "large"].includes(item.tier) && Number.isFinite(Date.parse(item.last_seen)));
}
