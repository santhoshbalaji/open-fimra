import { element } from "../portal/dom";
import { dossierCopy as c } from "./copy";
import type { Imagery, ImageryDay } from "./data";

const days = new Intl.DateTimeFormat("en-IN", { dateStyle: "medium", timeZone: "UTC" });
const snapshotOrigin = "https://wvs.earthdata.nasa.gov";

function snapshotUrl(href: string) {
  try {
    const url = new URL(href);
    return url.origin === snapshotOrigin && url.pathname === "/api/v1/snapshot"
      && !url.username && !url.password ? url.href : null;
  } catch {
    return null;
  }
}

function isBlank(image: HTMLImageElement) {
  // Worldview can return a valid black PNG for a date or grid cell with no data.
  const canvas = element("canvas");
  canvas.width = image.naturalWidth;
  canvas.height = image.naturalHeight;
  const context = canvas.getContext("2d");
  if (!context) return false;
  context.drawImage(image, 0, 0);
  const { data } = context.getImageData(0, 0, canvas.width, canvas.height);
  for (let pixel = 0; pixel < data.length; pixel += 4) {
    if (data[pixel + 3] && (data[pixel] || data[pixel + 1] || data[pixel + 2])) return false;
  }
  return true;
}

function snapshotControl(label: string, date: string, url: string, id: string) {
  const item = element("li");
  const button = element("button", c.imageryShow(label), "atlas-control");
  button.type = "button";
  button.setAttribute("aria-controls", id);
  const status = element("p", "", "dossier-imagery-status");
  status.setAttribute("role", "status");
  const figure = element("figure");
  figure.id = id;
  const caption = element("figcaption", c.imageryLimit);
  figure.append(caption);
  item.append(button, status, figure);
  let loaded = false;

  function show(expanded: boolean) {
    figure.hidden = !expanded;
    button.textContent = expanded ? c.imageryHide(label) : c.imageryShow(label);
    button.setAttribute("aria-expanded", String(expanded));
  }
  show(false);
  button.addEventListener("click", () => {
    if (button.hasAttribute("aria-disabled")) return;
    if (loaded) {
      show(figure.hidden);
      return;
    }
    button.setAttribute("aria-disabled", "true");
    status.textContent = c.imageryLoading;
    const image = element("img");
    image.alt = c.imageryAlt(label, date);
    image.crossOrigin = "anonymous";
    image.referrerPolicy = "no-referrer";
    function settle(available: boolean) {
      loaded = available;
      button.removeAttribute("aria-disabled");
      status.textContent = available ? "" : c.imageryImageUnavailable;
      if (available) {
        figure.prepend(image);
        show(true);
      }
    }
    image.addEventListener("error", () => settle(false), { once: true });
    image.addEventListener("load", () => {
      try {
        settle(!isBlank(image));
      } catch {
        // Some browser privacy settings prevent reading pixels from a canvas.
        settle(true);
      }
    }, { once: true });
    image.src = url;
  });
  return item;
}

function dayPanel(period: "before" | "after", day?: ImageryDay) {
  if (!day || !/^\d{4}-\d{2}-\d{2}$/.test(day.date) || !Array.isArray(day.snapshots)) return null;
  const instant = new Date(day.date);
  if (!Number.isFinite(instant.getTime())) return null;
  const date = c.imageryDate(days.format(instant));
  const heading = element("h3", period === "before" ? c.imageryBefore : c.imageryAfter);
  heading.id = `dossier-imagery-${period}`;
  const panel = element("section");
  panel.setAttribute("aria-labelledby", heading.id);
  const time = element("time", date);
  time.dateTime = day.date;
  panel.append(heading, time);
  if (day.date >= new Date().toISOString().slice(0, 10)) {
    panel.append(element("p", c.imageryDatePending));
    return panel;
  }

  const list = element("ul", "", "dossier-imagery-list");
  for (const [index, snapshot] of day.snapshots.entries()) {
    if (!snapshot || !Object.hasOwn(c.imageryLayers, snapshot.layer)) continue;
    const label = c.imageryLayers[snapshot.layer as keyof typeof c.imageryLayers];
    const url = snapshotUrl(snapshot.url);
    if (url) list.append(snapshotControl(label, date, url, `${heading.id}-${index}`));
  }
  if (!list.childElementCount) return null;
  panel.append(list);
  return panel;
}

export function imageryContent(imagery?: Imagery, crops?: HTMLElement | null) {
  const dates = element("div", "", "dossier-imagery-dates");
  for (const period of ["before", "after"] as const) {
    const panel = dayPanel(period, imagery?.[period]);
    if (panel) dates.append(panel);
  }
  if (!crops && (!dates.childElementCount || !imagery?.credit)) return null;
  const content = element("div", "", "dossier-imagery");
  if (crops) content.append(crops);
  if (dates.childElementCount && imagery?.credit) {
    content.append(element("p", c.imagerySource), dates, element("p", imagery.credit, "dossier-muted"));
  }
  return content;
}
