import type { Detail, EventSummary } from "../lib/dossier/data";
import type { PassRow } from "../lib/dossier/passes";
import { units } from "../lib/dossier/render";
import { formatCount } from "../lib/numbers";
import { element } from "../lib/portal/dom";
import { dayAndTime, timeLabel } from "../lib/timestamps";
import { lanes, spanWords, ticks, timeRange } from "./passes-time";

const hotspots = (count: number) => `${formatCount(count)} ${count === 1 ? "hotspot" : "hotspots"}`;
const timeOf = (date: string) => Object.assign(element("time", timeLabel(date)), { dateTime: date });
const dayTime = (date: string) => dayAndTime(date).join(", ");

/** Draw every pass on a line of time below the picture. Choosing one draws its outline. */
export function showTimeline(root: HTMLElement, event: EventSummary, newestFirst: readonly PassRow[], show?: (pass?: PassRow) => void) {
  const part = <T extends HTMLElement = HTMLElement>(name: string) => root.querySelector<T>(`[data-${name}]`)!;
  const passes = [...newestFirst].reverse();
  root.hidden = !passes.length;
  if (!passes.length) return;
  const detail: Detail | undefined = event.dossier;
  const missed = detail?.coverage?.not_seen_passes ?? [];
  const slots = detail?.meteosat?.rows ?? [];
  const chart = part("chart"), words = part("chosen"), all = part<HTMLButtonElement>("all-passes");
  const back = part<HTMLButtonElement>("earlier"), next = part<HTMLButtonElement>("later"), toggle = part<HTMLButtonElement>("play-passes");
  const icon = toggle.querySelector("path")!;

  const range = timeRange([...passes.map(pass => pass.date), ...missed.map(([date]) => date), ...slots.map(slot => slot.observed_at)]);
  const across = (date: string | number) => `${100 * (new Date(date).getTime() - range.start) / (range.end - range.start)}%`;
  const rows = lanes([...passes.map(pass => pass.satellite), ...missed.map(([, satellite]) => satellite)], slots.length > 0);
  const satellites = new Set(passes.map(pass => pass.satellite.split(" ")[0])).size;
  part("summary").textContent = passes.length === 1 ? `Seen once, by ${passes[0].satellite.split(" ")[0]}.`
    : `Seen ${formatCount(passes.length)} times in ${spanWords(Date.parse(passes.at(-1)!.date) - Date.parse(passes[0].date))}, by ${formatCount(satellites)} ${satellites === 1 ? "satellite" : "satellites"}.`;

  const cursor = element("i", "", "cursor");
  const track = (...marks: HTMLElement[]) => { const line = element("div", "", "track"); line.append(...marks); return line; };
  const dots = passes.map(pass => {
    const dot = element("i", "", "seen");
    dot.style.insetInlineStart = across(pass.date);
    dot.style.setProperty("--size", `${Math.min(26, 8 + 2.4 * Math.sqrt(pass.count ?? 1))}px`);
    dot.title = [dayTime(pass.date), pass.satellite, pass.count == null ? "" : hotspots(pass.count)].filter(Boolean).join(" · ");
    return dot;
  });
  const plot = element("div", "", "plot");
  const marks = ticks(range).map(({ at, label }) => {
    const tick = element("i", "", "tick");
    tick.style.insetInlineStart = across(at);
    const text = element("span", label);
    // Near the end, move the label back so it stays inside the page.
    const share = (at - range.start) / (range.end - range.start);
    text.style.setProperty("--back", `${-50 - 50 * Math.max(0, share - .88) / .12}%`);
    tick.append(text);
    return tick;
  });
  plot.append(...marks, cursor, ...rows.map(({ name }) => track(
    ...missed.filter(([, satellite]) => satellite === name).map(([date, satellite]) => {
      const ring = element("i", "", "unseen");
      ring.style.insetInlineStart = across(date);
      ring.title = `${dayTime(date)} · ${satellite} · No hotspot here`;
      return ring;
    }),
    ...(name.startsWith("Meteosat") ? slots.map(slot => {
      const bar = element("i", "", "slot");
      bar.style.insetInlineStart = across(slot.observed_at);
      bar.style.inlineSize = `${100 * 900_000 / (range.end - range.start)}%`;
      return bar;
    }) : dots.filter((_, i) => passes[i].satellite.split(" ")[0] === name)))));
  const names = element("div", "", "names");
  names.append(...rows.map(({ name, provider }) => { const label = element("p", name); label.append(element("small", provider)); return label; }));
  chart.replaceChildren(names, plot);
  part("unseen-key").hidden = !missed.length;
  part("slot-key").hidden = !slots.length;

  let at = -1;
  let timer: number | undefined;
  function pause() {
    clearInterval(timer);
    timer = undefined;
    toggle.setAttribute("aria-label", "Play every pass");
    icon.setAttribute("d", "M8 5l11 7-11 7z");
    words.setAttribute("aria-live", "polite");
  }
  function choose(index: number) {
    at = index;
    const pass = passes[at];
    dots.forEach((dot, i) => {
      dot.classList.toggle("is-chosen", i === at);
      dot.classList.toggle("is-later", Boolean(pass) && i > at);
    });
    cursor.hidden = !pass;
    all.hidden = !pass || passes.length === 1;
    back.disabled = at <= 0;
    next.disabled = at === passes.length - 1;
    if (pass) {
      cursor.style.insetInlineStart = across(pass.date);
      const more = [pass.satellite, pass.count == null ? "" : hotspots(pass.count),
        pass.max == null ? "" : `up to ${units(pass.max, "MW")}`, pass.outline ? "" : "no outline from this pass"].filter(Boolean).join(" · ");
      words.replaceChildren(timeOf(pass.date), element("small", more));
    } else {
      words.replaceChildren("Every pass together", element("small", "Play, or choose a dot, to see one pass on the map."));
    }
    show?.(pass);
  }
  function step(by: number) { pause(); choose(at + by); }
  toggle.onclick = () => {
    if (timer) return pause();
    words.setAttribute("aria-live", "off");
    choose(at === passes.length - 1 ? 0 : at + 1);
    toggle.setAttribute("aria-label", "Pause");
    icon.setAttribute("d", "M9 6v12M15 6v12");
    timer = window.setInterval(() => {
      if (at === passes.length - 1) pause();
      else choose(at + 1);
    }, passes.length > 12 ? 700 : 1100);
  };
  back.onclick = () => step(-1);
  next.onclick = () => step(1);
  all.onclick = () => { pause(); choose(-1); toggle.focus({ preventScroll: true }); };
  part("controls").classList.toggle("is-single", passes.length === 1);

  /** A finger is wider than a dot, so take the nearest one. */
  function nearest({ clientX, clientY }: PointerEvent) {
    let best = 0, least = Infinity;
    dots.forEach((dot, i) => {
      const box = dot.getBoundingClientRect();
      const far = Math.hypot(clientX - box.x - box.width / 2, (clientY - box.y - box.height / 2) / 2);
      if (far < least) [best, least] = [i, far];
    });
    return best;
  }
  if (passes.length > 1) {
    plot.onpointerdown = event => {
      if (event.button) return;
      pause();
      choose(nearest(event));
      plot.setPointerCapture(event.pointerId);
    };
    plot.onpointermove = event => {
      if (!plot.hasPointerCapture(event.pointerId)) return;
      const index = nearest(event);
      if (index !== at) choose(index);
    };
  }
  pause();
  choose(passes.length === 1 ? 0 : -1);

  part("rows").replaceChildren(...newestFirst.map(pass => {
    const name = element("span"), row = element("div"), item = element("li");
    name.append(timeOf(pass.date), element("small", pass.satellite + (pass.max == null ? "" : ` · up to ${units(pass.max, "MW")}`)));
    row.append(name);
    if (pass.count != null) {
      const count = element("b", formatCount(pass.count));
      count.append(element("span", pass.count === 1 ? " hotspot" : " hotspots", "sr-only"));
      row.append(count);
    }
    item.append(row);
    return item;
  }));
}
