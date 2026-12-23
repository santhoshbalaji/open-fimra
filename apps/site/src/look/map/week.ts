import type { HotspotFeature } from "../../lib/fire-map/publication";
import { formatCount } from "../../lib/numbers";
import { dateLabel } from "../../lib/portal/charts";
import { element } from "../../lib/portal/dom";
import type { FireMapCanvas } from "./canvas";

const dayMs = 86_400_000;
const indiaDay = (time: number) => new Date(time + 19_800_000).toISOString().slice(0, 10);

/** Play the last seven days on the map, one day at a time. */
export function weekPlayer(root: HTMLElement, options: {
  cutoff: () => number;
  points: () => Promise<HotspotFeature[]>;
  draw: FireMapCanvas["setDay"];
  playing: (on: boolean) => void;
}) {
  const part = <T extends HTMLElement>(name: string) => root.querySelector<T>(`[data-${name}]`)!;
  const open = part<HTMLButtonElement>("play-open"), toggle = part<HTMLButtonElement>("play-toggle");
  const panel = part("play-panel"), bars = part("play-days"), words = part("play-words"), said = part("play-said");
  const icon = toggle.querySelector("path")!;
  const openWords = open.querySelector("span")!;
  let days: { day: string; points: HotspotFeature[] }[] = [];
  let at = 0;
  let timer: number | undefined;
  let turn = 0;
  let what = "";

  const sentence = () => `${formatCount(days[at].points.length)} on ${dateLabel(days[at].day)}${at === days.length - 1 ? " so far" : ""}`;
  function pause() {
    clearInterval(timer);
    timer = undefined;
    toggle.setAttribute("aria-label", "Play the week");
    icon.setAttribute("d", "M8 5l11 7-11 7z");
  }
  function show(index: number) {
    at = index;
    options.draw(days[at].points, days[at - 1]?.points ?? []);
    [...bars.children].forEach((button, i) => button.setAttribute("aria-pressed", String(i === at)));
    words.textContent = sentence();
  }
  function play() {
    show(at === days.length - 1 ? 0 : at + 1);
    toggle.setAttribute("aria-label", "Pause");
    icon.setAttribute("d", "M9 6v12M15 6v12");
    timer = window.setInterval(() => {
      show(at + 1);
      // Read out only the last day, not a new number every second.
      if (at === days.length - 1) { pause(); said.textContent = sentence(); }
    }, 1000);
  }
  function drawBars() {
    const largest = Math.max(1, ...days.map(({ points }) => points.length));
    bars.replaceChildren(...days.map(({ day, points }, i) => {
      const button = element("button"), bar = element("i");
      button.type = "button";
      button.setAttribute("aria-label", `${dateLabel(day)}, ${formatCount(points.length)} hotspots`);
      bar.style.blockSize = `${100 * points.length / largest}%`;
      button.append(bar, element("span", String(Number(day.slice(8)))));
      button.addEventListener("click", () => { pause(); show(i); });
      return button;
    }));
  }
  async function load() {
    const current = ++turn;
    pause();
    open.disabled = true;
    openWords.textContent = "Loading the week…";
    try {
      const points = await options.points();
      if (current !== turn) return;
      const byDay = Map.groupBy(points, point => indiaDay(Date.parse(point.properties.observed_at)));
      days = Array.from({ length: 7 }, (_, i) => indiaDay(options.cutoff() - (6 - i) * dayMs))
        .map(day => ({ day, points: byDay.get(day) ?? [] }));
      drawBars();
      const first = panel.hidden;
      open.hidden = true;
      panel.hidden = false;
      if (first) { options.playing(true); at = 6; play(); toggle.focus({ preventScroll: true }); }
      else show(at);
    } catch {
      if (current !== turn) return;
      close();
      openWords.textContent = "Couldn’t load the week. Try again";
    } finally {
      if (current === turn) open.disabled = false;
    }
  }
  function close() {
    turn++;
    pause();
    open.disabled = false;
    open.hidden = false;
    openWords.textContent = "Play the week";
    if (panel.hidden) return;
    panel.hidden = true;
    said.textContent = "";
    options.playing(false);
  }
  toggle.addEventListener("click", () => timer ? pause() : play());
  open.addEventListener("click", () => void load());
  part("play-close").addEventListener("click", () => { close(); open.focus({ preventScroll: true }); });
  return {
    /** Offer the player for what the map shows, or put it away. An open player follows a new place. */
    offer(next: string) {
      if (next === what) return;
      what = next;
      root.hidden = !next;
      if (!next) close();
      else if (!panel.hidden) void load();
      else close();
    },
  };
}
