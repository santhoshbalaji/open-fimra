import { istDate } from "./timestamps.ts";

/** A page as it was built, so nothing the reader chose or searched for can be in it. */
export interface CountedPage { website: string; hostname: string; url: string; title: string }

export type CountedAction = "Near me used" | "Fire opened" | "Latest picture on" | "Detailed picture on"
  | "Place saved" | "Link shared" | "File downloaded" | "Search used" | "TV view opened";

type Tag = "new" | "back";

export function visitTag(storage: Pick<Storage, "getItem" | "setItem">, now = new Date()): Tag | undefined {
  try {
    const key = "fimra-last-visit";
    const today = istDate(+now);
    const note = /^(\d{4}-\d{2}-\d{2}) (new|back)$/.exec(storage.getItem(key) ?? "");
    let tag: Tag = "new";
    if (note) {
      const day = new Date(note[1]);
      if (Number.isFinite(+day) && day.toISOString().slice(0, 10) === note[1]) {
        if (note[1] < today) tag = "back";
        if (note[1] === today && note[2] === "back") tag = "back";
      }
    }
    storage.setItem(key, `${today} ${tag}`);
    return tag;
  } catch {
    return undefined;
  }
}

/** An action or a speed goes out without a title, and from a state or district page without the place. */
export const placeless = (url: string) => url.replace(/\/(places|parks)\/.+$/, "/$1/");
export const isPlacePage = (url: string) => placeless(url) !== url;

export function referringSite(referrer: string, hostname: string) {
  try {
    const from = new URL(referrer);
    if (from.hostname !== hostname && /^https?:$/.test(from.protocol)) return `${from.origin}/`;
  } catch { /* Opened directly. */ }
}

type Speed = Partial<Record<"lcp" | "inp" | "cls" | "fcp" | "ttfb", number>>;

export function pageSpeed(speed: Speed): Speed | undefined {
  const result: Speed = {};
  for (const key of ["lcp", "inp", "cls", "fcp", "ttfb"] as const) {
    const value = speed[key];
    if (value === undefined || !Number.isFinite(value) || value < 0) continue;
    result[key] = key === "cls" ? Math.min(100, value) : Math.min(60_000, Math.round(value));
  }
  if (result.fcp !== undefined || result.lcp !== undefined) return result;
}

interface Shift extends PerformanceEntry { value: number; hadRecentInput: boolean }
interface Interaction extends PerformanceEntry { interactionId?: number }

function measureSpeed(meta: HTMLMetaElement, sendSpeed: (speed: Speed) => void) {
  const supported = window.PerformanceObserver?.supportedEntryTypes ?? [];
  if (meta.hasAttribute("data-opened-hidden") || !supported.length) return;
  const speed: Speed = {};
  const firstHidden = Number(meta.dataset.firstHidden ?? Infinity);
  const finish: (() => void)[] = [];
  function watch<T extends PerformanceEntry>(type: string, each: (entry: T) => void, durationThreshold?: number) {
    if (!supported.includes(type)) return false;
    const read = (entry: PerformanceEntry) => { if (entry.startTime <= firstHidden) each(entry as T); };
    const observer = new PerformanceObserver(list => list.getEntries().forEach(read));
    try {
      observer.observe({ type, buffered: true, ...durationThreshold && { durationThreshold } });
    } catch { return false; }
    finish.push(() => {
      observer.takeRecords().forEach(read);
      observer.disconnect();
    });
    return true;
  }
  watch("paint", entry => { if (entry.name === "first-contentful-paint") speed.fcp = entry.startTime; });
  watch("largest-contentful-paint", entry => { speed.lcp = entry.startTime; });
  watch<Interaction>("event", entry => {
    if (entry.interactionId) speed.inp = Math.max(speed.inp ?? 0, entry.duration);
  }, 16);

  let burst = 0, first = 0, last = 0;
  if (watch<Shift>("layout-shift", entry => {
    if (entry.hadRecentInput) return;
    if (!burst || entry.startTime - last >= 1000 || entry.startTime - first > 5000) {
      first = entry.startTime;
      burst = 0;
    }
    last = entry.startTime;
    burst += entry.value;
    speed.cls = Math.max(speed.cls ?? 0, burst);
  })) speed.cls = 0;

  function hidden() {
    if (!document.hidden && !Number.isFinite(firstHidden)) return;
    document.removeEventListener("visibilitychange", hidden);
    finish.forEach(stop => stop());
    const navigation = performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming | undefined;
    speed.ttfb = navigation?.responseStart;
    const measured = pageSpeed(speed);
    if (measured) sendSpeed(measured);
  }
  if (Number.isFinite(firstHidden)) hidden();
  else document.addEventListener("visibilitychange", hidden);
}

type Send = (type: "event" | "performance", details: { name?: CountedAction; url?: string; title?: string; referrer?: string } & Speed) => void;
let send: Send | null | undefined;
let countedNear = false, onPlacePage = false;

export function startVisits() {
  if (send !== undefined) return send;
  send = null;
  const meta = document.querySelector<HTMLMetaElement>('meta[name="visit"][data-labels]');
  if (!meta) return;
  const page: CountedPage = JSON.parse(meta.content);
  const actionsOnly = meta.hasAttribute("data-actions-only");
  let tag: Tag | undefined;
  if (!actionsOnly) {
    try { tag = visitTag(localStorage); } catch { /* Access to localStorage itself can be blocked. */ }
  }
  const { title, ...general } = page;
  general.url = placeless(page.url);
  onPlacePage = isPlacePage(page.url);
  const base = { ...general, language: navigator.language, screen: `${screen.width}x${screen.height}`, tag };
  const post: Send = (type, details) => {
    // A plain-text POST can leave during navigation without waiting for a CORS preflight.
    void fetch(meta.dataset.to!, {
      method: "POST", body: JSON.stringify({ type, payload: { ...base, ...details } }),
      headers: { "Content-Type": "text/plain" }, credentials: "omit", referrerPolicy: "no-referrer", keepalive: true,
      signal: AbortSignal.timeout?.(10_000),
    }).catch(() => {});
  };
  send = post;

  const labels = meta.dataset.labels;
  const referrer = referringSite(document.referrer, page.hostname);
  const visit = () => post("event", { url: labels ? `${page.url}?${labels}` : page.url, title, referrer });
  if (!actionsOnly) {
    if (document.readyState === "complete") visit();
    else addEventListener("load", visit, { once: true });
    measureSpeed(meta, speed => post("performance", speed));
  }

  document.addEventListener("click", event => {
    if (event.defaultPrevented || event.button || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    const link = (event.target as Element).closest?.<HTMLAnchorElement>("a[href]");
    if (!link) return;
    if (link.hasAttribute("data-month-file")) countAction("File downloaded");
    if (link.origin !== location.origin) return;
    const query = new URLSearchParams(link.search);
    if (query.has("fire") || query.has("hotspot")) countAction("Fire opened");
  });
  return send;
}

export function countAction(name: CountedAction) {
  const post = startVisits();
  if (!post || (name === "Near me used" && countedNear)) return;
  // Next to the visit to this page, it would show which place was saved.
  if (name === "Place saved" && onPlacePage) return;
  if (name === "Near me used") countedNear = true;
  post("event", { name });
}
