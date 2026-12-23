import { dayAndTime } from "../../lib/timestamps";

const minute = 60_000;
/** New data comes out every 15 minutes. */
const checkEvery = 3 * minute;
const stayFor = minute;
const idleAfter = 4000;

/** Fill the screen, keep it awake, look for new data, and move between places. */
export function tvView(bar: HTMLElement, options: {
  refresh: () => Promise<void>;
  /** Show the next place. */
  move: () => Promise<void>;
  touring: () => boolean;
  changed: (on: boolean) => void;
}) {
  const page = document.documentElement;
  const problem = bar.querySelector<HTMLElement>("[data-tv-problem]")!;
  const full = bar.querySelector<HTMLButtonElement>("[data-tv-full]")!;
  let on = false;
  let checking = 0, moving = 0, resting = 0;
  let lock: WakeLockSentinel | undefined;
  let lastGood = Date.now();

  const canFill = Boolean(document.fullscreenEnabled);
  const fill = () => { if (canFill && !document.fullscreenElement) void page.requestFullscreen().catch(() => {}); };
  const showFull = () => { full.hidden = !canFill || Boolean(document.fullscreenElement); };
  async function stayAwake() {
    if (!on || document.hidden || lock && !lock.released) return;
    try {
      const next = await navigator.wakeLock.request("screen");
      if (on) lock = next; else await next.release();
    } catch { /* The screen then follows the settings of the device. */ }
  }

  async function check() {
    clearTimeout(checking);
    try {
      await options.refresh();
      lastGood = Date.now();
      problem.hidden = true;
    } catch {
      problem.textContent = `No new data since ${dayAndTime(new Date(lastGood).toISOString())[1]}. This is the last map. We keep trying.`;
      problem.hidden = false;
    }
    // Leaving the TV view while a check runs must not start another one.
    clearTimeout(checking);
    if (on) checking = window.setTimeout(check, problem.hidden ? checkEvery : minute);
  }
  function wait() {
    clearTimeout(moving);
    if (!on || !options.touring()) return;
    moving = window.setTimeout(() => {
      // Without a connection the next place may have no map, so stay here.
      void (problem.hidden ? options.move() : Promise.resolve()).catch(() => {}).then(wait);
    }, stayFor);
  }
  function wake() {
    if (!on) return;
    delete page.dataset.tvIdle;
    clearTimeout(resting);
    resting = window.setTimeout(() => { if (on && !bar.contains(document.activeElement)) page.dataset.tvIdle = ""; }, idleAfter);
  }

  function set(next: boolean) {
    if (next === on) return;
    on = next;
    if (on) page.dataset.tv = ""; else { delete page.dataset.tv; delete page.dataset.tvIdle; }
    bar.hidden = !on;
    problem.hidden = true;
    lastGood = Date.now();
    clearTimeout(checking);
    clearTimeout(resting);
    if (on) checking = window.setTimeout(check, checkEvery);
    else {
      void lock?.release().catch(() => {});
      lock = undefined;
      if (document.fullscreenElement) void document.exitFullscreen().catch(() => {});
    }
    showFull();
    wait();
    wake();
    void stayAwake();
    options.changed(on);
  }

  full.addEventListener("click", fill);
  document.addEventListener("fullscreenchange", showFull);
  for (const name of ["pointermove", "pointerdown", "keydown"]) addEventListener(name, wake, { passive: true });
  addEventListener("online", () => { if (on) void check(); });
  document.addEventListener("visibilitychange", () => {
    if (!on || document.hidden) return;
    void stayAwake();
    void check();
  });
  return { set, fill, wait, on: () => on };
}
