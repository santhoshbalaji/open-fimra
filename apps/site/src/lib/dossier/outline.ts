import { element, graphic } from "../portal/dom";
import { snapshotLabel } from "../timestamps";
import { dossierCopy as c } from "./copy";
import type { EventSummary, Outline } from "./data";

export type Bounds = [number, number, number, number];

function polygons(shape: Outline) {
  return shape.type === "Polygon" ? [shape.coordinates] : shape.coordinates;
}

function extent(shapes: Outline[]): Bounds {
  const patch: Bounds = [Infinity, Infinity, -Infinity, -Infinity];
  for (const shape of shapes) for (const polygon of polygons(shape)) for (const ring of polygon) {
    for (const [lon, lat] of ring) {
      patch[0] = Math.min(patch[0], lon);
      patch[1] = Math.min(patch[1], lat);
      patch[2] = Math.max(patch[2], lon);
      patch[3] = Math.max(patch[3], lat);
    }
  }
  return patch;
}

export function drawOutline(svg: SVGSVGElement, shape: Outline, bounds: Bounds) {
  const [west, south, east, north] = bounds;
  const cos = Math.cos((south + north) / 2 * Math.PI / 180);
  const scale = Math.min(540 / ((east - west) * cos), 210 / (north - south));
  const path = polygons(shape).flatMap(polygon => polygon.map(ring => ring.map(([lon, lat], i) =>
    `${i ? "L" : "M"}${(300 + (lon - (west + east) / 2) * scale * cos).toFixed(1)},${(135 - (lat - (south + north) / 2) * scale).toFixed(1)}`,
  ).join("") + "Z")).join("");
  const northLabel = graphic("text", { x: 564, y: 38, "text-anchor": "middle" });
  northLabel.textContent = c.north;
  svg.replaceChildren(graphic("path", { d: path, class: "dossier-outline-shape", "fill-rule": "evenodd" }),
    northLabel, graphic("path", { d: "M564 45v22m0-22-4 6m4-6 4 6", class: "dossier-north" }));
}

export function outlinePanel(event: EventSummary, legacy?: Outline | null) {
  const content = element("div", "", "dossier-outlines");
  const detail = event.dossier;
  const rows = detail?.passes?.rows ?? [];
  const overview = detail?.overview ?? legacy;
  const shapes = rows.flatMap(pass => pass.outline ? [pass.outline] : []);
  if (overview) shapes.push(overview);
  if (!shapes.length) {
    content.append(element("p", c.outlineMissing));
    return content;
  }
  const bounds = extent(shapes);
  const controls = element("div", "", "dossier-map-controls");
  const fallback = graphic("svg", { viewBox: "0 0 600 270", role: "img", class: "dossier-static-outline" });
  const unavailable = element("p", c.outlineMissing, "dossier-outline-empty");
  const interactive = element("div", "", "dossier-map");
  const status = element("p", "", "dossier-muted");
  status.setAttribute("role", "status");
  const open = element("button", c.openMap);
  const close = element("button", c.closeMap);
  open.type = close.type = "button";
  interactive.hidden = unavailable.hidden = close.hidden = true;
  controls.append(open, close);
  let shape: Outline | undefined;
  let loading = false;
  let updateMap: ((shape: Outline) => void) | undefined;
  let destroyMap: (() => void) | undefined;

  function select(outline: Outline | undefined, label: string) {
    shape = outline;
    fallback.setAttribute("aria-label", label);
    fallback.toggleAttribute("hidden", !outline || !interactive.hidden);
    unavailable.hidden = !!outline;
    open.disabled = loading || !outline;
    if (!loading) status.textContent = "";
    if (outline) {
      drawOutline(fallback, outline, bounds);
      updateMap?.(outline);
    } else if (destroyMap) {
      restore();
    }
  }

  function restore() {
    destroyMap?.();
    destroyMap = updateMap = undefined;
    interactive.replaceChildren();
    interactive.hidden = close.hidden = true;
    open.hidden = false;
    fallback.toggleAttribute("hidden", !shape);
  }

  open.addEventListener("click", async () => {
    if (loading || !shape) return;
    loading = true;
    open.disabled = true;
    status.textContent = c.openingMap;
    try {
      const { createOutlineMap, mapStyles } = await import("./map");
      await mapStyles;
      if (!shape) {
        status.textContent = "";
        return;
      }
      interactive.hidden = false;
      const map = createOutlineMap(interactive, bounds, shape);
      updateMap = map.update;
      destroyMap = map.destroy;
      await map.ready;
      if (!destroyMap) return;
      fallback.setAttribute("hidden", "");
      open.hidden = true;
      close.hidden = false;
      status.textContent = "";
      if (document.activeElement === document.body || document.activeElement === open) close.focus();
    } catch {
      restore();
      status.textContent = c.mapUnavailable;
    } finally {
      loading = false;
      open.disabled = !shape;
    }
  });
  close.addEventListener("click", () => {
    restore();
    open.focus();
  });

  if (rows.some(row => row.outline)) {
    const label = element("label", c.choosePass);
    const picker = element("select");
    const passLabel = (index: number) => {
      const { observed_at: date, satellite } = rows[index];
      return `${satellite ?? "VIIRS"} · ${snapshotLabel(date)}`;
    };
    rows.forEach((_, i) => picker.add(new Option(passLabel(i), String(i))));
    picker.selectedIndex = rows.findLastIndex(row => row.outline);
    label.append(picker);
    controls.prepend(label);
    const selected = () => select(rows[picker.selectedIndex].outline, passLabel(picker.selectedIndex));
    picker.addEventListener("change", selected);
    selected();
  } else {
    select(overview ?? undefined, c.outlineOverview);
  }
  content.append(element("p", c.outlineDescription, "dossier-muted"), controls, status, fallback, unavailable, interactive);
  if (detail?.passes?.partial || detail?.overview_partial || event.footprint?.partial) {
    content.append(element("p", c.outlinePartial, "dossier-muted"));
  }
  return content;
}
