import { formatCount } from "../../lib/numbers";
import { dateLabel } from "../../lib/portal/charts";
import { element } from "../../lib/portal/dom";
import type { FireMapCanvas, PlaybackPoint } from "./canvas";
import { weekDays, type WeekDay } from "./day";

/** Play the last seven days on the map, one day at a time. The seven days start and end during a day, so they touch eight dates. */
export function weekPlayer(root: HTMLElement, options: {
  cutoff: () => number;
  points: () => Promise<PlaybackPoint[]>;
  large: () => boolean;
  draw: FireMapCanvas["setDay"];
  playing: (on: boolean) => void;
}) {
  const part = <T extends HTMLElement>(name: string) => root.querySelector<T>(`[data-${name}]`)!;
  const open = part<HTMLButtonElement>("play-open"), toggle = part<HTMLButtonElement>("play-toggle");
  const panel = part("play-panel"), bars = part("play-days"), words = part("play-words"), said = part("play-said");
  const icon = toggle.querySelector("path")!;
  const openWords = open.querySelector("span")!;
  let days: WeekDay[] = [];
  let at = 0;
  let timer: number | undefined;
  let turn = 0;
  let what = "";
  let waiting = false;

  /** Say when only a part of the day is in the seven days. */
  const partOf = (index: number) => days[index].from ? `, from ${days[index].from}` : index === days.length - 1 ? " so far" : "";
  const sentence = () => `${formatCount(days[at].points.length)} on ${dateLabel(days[at].day)}${partOf(at)}`;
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
    part("play-subject").textContent = options.large() ? "Large possible fires in forest or tree cover." : "Hotspots in forest or tree cover.";
    part("play-part").textContent = days[0].from ? ` The first day starts at ${days[0].from} IST.` : "";
    const largest = Math.max(1, ...days.map(({ points }) => points.length));
    bars.replaceChildren(...days.map(({ day, points, from }, i) => {
      const button = element("button"), bar = element("i");
      button.type = "button";
      button.toggleAttribute("data-part-day", Boolean(from));
      button.setAttribute("aria-label", `${dateLabel(day)}${partOf(i)}, ${formatCount(points.length)} ${options.large() ? "large possible fires" : "hotspots"}`);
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
      days = weekDays(points, options.cutoff());
      drawBars();
      const first = panel.hidden;
      open.hidden = true;
      panel.hidden = false;
      if (first) { options.playing(true); at = days.length - 1; play(); toggle.focus({ preventScroll: true }); }
      else show(Math.min(at, days.length - 1));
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
    open.disabled = waiting;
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
    load,
    /** Offer the player for what the map shows, or put it away. An open player follows a new place.
     * The row keeps its place while the map is on its way. */
    offer(next: string, ready: boolean) {
      if (!ready) open.disabled = waiting = true;
      else if (waiting) open.disabled = waiting = false;
      if (next === what) return;
      what = next;
      root.hidden = !next;
      if (!next) close();
      else if (!panel.hidden && ready) void load();
      else close();
    },
  };
}
