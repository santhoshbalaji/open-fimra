import type { GeometryCollection, Polygon } from "geojson";
import { formatMeasurement } from "../numbers";
import { element, graphic, link } from "../portal/dom";
import { snapshotLabel } from "../timestamps";
import { dossierCopy as c } from "./copy";
import { drawOutline, type Bounds } from "./outline";

const file = /^[0-9a-f]{64}\.webp$/;
const outline = /^[0-9a-f]{64}\.geojson$/;
const sources = {
  "sentinel-2-c1-l2a": c.opticalSentinel,
  "landsat-c2-l2": c.opticalLandsat,
};

interface Crop {
  file: string;
  collection: keyof typeof sources;
  acquired_at: string;
  credit: string;
  clear_share: number;
}

interface Manifest {
  schema_version: number;
  width: number;
  height: number;
  bounds: Bounds;
  crops: Partial<Record<"before" | "after", Crop>>;
  burn_scar?: { file: string | null; clear_overlap: number } | null;
}

async function load<T>(url: URL): Promise<T> {
  const response = await fetch(url, { credentials: "omit", signal: AbortSignal.timeout(12_000) });
  if (!response.ok) throw new Error("Imagery unavailable");
  return response.json();
}

function cropPanel(crop: Crop, period: "before" | "after", manifest: Manifest, url: URL) {
  if (!file.test(crop.file) || !Object.hasOwn(sources, crop.collection) || !Number.isFinite(Date.parse(crop.acquired_at))) {
    return null;
  }
  const source = sources[crop.collection];
  const date = snapshotLabel(crop.acquired_at);
  const image = element("img");
  image.alt = c.imageryAlt(source, date);
  image.width = manifest.width;
  image.height = manifest.height;
  image.referrerPolicy = "no-referrer";
  const status = element("p", "", "dossier-muted");
  status.setAttribute("role", "status");
  image.addEventListener("error", () => {
    image.hidden = true;
    status.textContent = c.imageryImageUnavailable;
  });
  image.src = new URL(crop.file, url).href;
  const caption = element("figcaption", crop.credit);
  const figure = element("figure");
  figure.append(image, caption, status);
  const panel = element("section");
  panel.append(element("h3", period === "before" ? c.imageryBefore : c.imageryAfter),
    element("p", source), Object.assign(element("time", date), { dateTime: crop.acquired_at }),
    element("p", c.opticalClear(formatMeasurement(crop.clear_share * 100)), "dossier-muted"), figure);
  return panel;
}

async function scarPanel(scar: NonNullable<Manifest["burn_scar"]>, bounds: Bounds, url: URL) {
  const panel = element("section", "", "dossier-estimate");
  panel.append(element("h3", c.burnScar), element("p", c.burnScarLimit),
    element("p", c.burnScarOverlap(formatMeasurement(scar.clear_overlap * 100)), "dossier-muted"));
  if (!scar.file) {
    panel.append(element("p", c.burnScarEmpty));
  } else if (outline.test(scar.file)) {
    const vector = new URL(scar.file, url);
    try {
      const result = await load<GeometryCollection>(vector);
      if (result.type !== "GeometryCollection") throw new Error("Invalid outline");
      const coordinates = result.geometries.filter((part): part is Polygon => part.type === "Polygon")
        .map(part => part.coordinates);
      if (!coordinates.length) throw new Error("Empty outline");
      const svg = graphic("svg", { viewBox: "0 0 600 270", role: "img", class: "dossier-static-outline",
        "aria-label": c.burnScar });
      drawOutline(svg, { type: "MultiPolygon", coordinates }, bounds);
      panel.append(svg, link(c.burnScarDownload, vector.href));
    } catch {
      panel.append(element("p", c.burnScarUnavailable));
    }
  }
  return panel;
}

export function opticalImagery(path: string, objectUrl: string) {
  if (!/^imagery\/[0-9a-f]{64}\.json$/.test(path)) return null;
  const url = new URL(path, objectUrl);
  const details = element("details", "", "dossier-optical");
  const contents = element("div");
  const status = element("p", "", "dossier-muted");
  status.setAttribute("role", "status");
  details.append(element("summary", c.opticalShow), status, contents);
  let started = false;
  details.addEventListener("toggle", async () => {
    if (!details.open || started) return;
    started = true;
    status.textContent = c.imageryLoading;
    try {
      const manifest = await load<Manifest>(url);
      if (manifest.schema_version !== 1 || !Array.isArray(manifest.bounds) || manifest.bounds.length !== 4
          || !manifest.bounds.every(Number.isFinite) || manifest.bounds[0] >= manifest.bounds[2]
          || manifest.bounds[1] >= manifest.bounds[3] || ![manifest.width, manifest.height].every(
            size => Number.isInteger(size) && size >= 1 && size <= 512)) throw new Error("Invalid imagery manifest");
      const crops = element("div", "", "dossier-imagery-dates");
      for (const period of ["before", "after"] as const) {
        const crop = manifest.crops[period];
        const panel = crop && cropPanel(crop, period, manifest, url);
        if (panel) crops.append(panel);
      }
      if (!crops.childElementCount) throw new Error("Empty imagery manifest");
      contents.replaceChildren(element("p", c.opticalMask), crops, link(c.opticalEvidence, url.href));
      status.textContent = "";
      if (manifest.burn_scar) contents.append(await scarPanel(manifest.burn_scar, manifest.bounds, url));
    } catch {
      status.textContent = c.imageryImageUnavailable;
      started = false;
    }
  });
  return details;
}
