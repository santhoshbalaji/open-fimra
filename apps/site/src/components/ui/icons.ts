export const icons = {
  play: "M5 3v10l8-5z",
  pause: "M6 3v10m4-10v10",
  chevronDown: "m4 6 4 4 4-4",
  check: "m3 8 3 3 7-7",
  clock: "M8 4v4l3 2 M14 8a6 6 0 1 1-12 0 6 6 0 0 1 12 0Z",
  error: "M8 4v5m0 2.5v.25 M14 8a6 6 0 1 1-12 0 6 6 0 0 1 12 0Z",
  info: "M8 7v4m0-6.5v.25 M14 8a6 6 0 1 1-12 0 6 6 0 0 1 12 0Z",
  disabled: "M4 12 12 4 M14 8a6 6 0 1 1-12 0 6 6 0 0 1 12 0Z",
  archive: "M3 6h10v7H3z M2 3h12v3H2z M6 9h4",
  cloud: "M4 12a3 3 0 0 1 0-6 4 4 0 0 1 7.5 1.5A2.25 2.25 0 1 1 12 12Z",
  close: "m4 4 8 8m0-8-8 8",
  search: "M10.5 10.5 14 14m-2-7a5 5 0 1 1-10 0 5 5 0 0 1 10 0Z",
} as const;

export type IconName = keyof typeof icons;
export type StatusTone = "ok" | "warn" | "error" | "neutral";
export const statusIcons = { ok: "check", warn: "clock", error: "error", neutral: "info" } as const;

export function svgIcon(name: IconName) {
  const namespace = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(namespace, "svg");
  const path = document.createElementNS(namespace, "path");
  for (const [key, value] of Object.entries({
    width: "16", height: "16", viewBox: "0 0 16 16", fill: "none",
    stroke: "currentColor", "stroke-width": "1.5", "stroke-linecap": "round",
    "stroke-linejoin": "round", "aria-hidden": "true",
  })) svg.setAttribute(key, value);
  path.setAttribute("d", icons[name]);
  svg.append(path);
  return svg;
}

export function setStatusTone(pill: Element, tone: StatusTone, icon: IconName = statusIcons[tone]) {
  (pill as HTMLElement).dataset.tone = tone;
  pill.querySelector("[data-status-icon]")?.replaceChildren(svgIcon(icon));
}

export function statusPill(label: string, tone: StatusTone = "neutral", icon: IconName = statusIcons[tone]) {
  const pill = document.createElement("span");
  pill.className = "status-pill";
  const mark = document.createElement("span");
  mark.dataset.statusIcon = "";
  const text = document.createElement("span");
  text.dataset.feedLabel = "";
  text.textContent = label;
  pill.append(mark, text);
  setStatusTone(pill, tone, icon);
  return pill;
}
