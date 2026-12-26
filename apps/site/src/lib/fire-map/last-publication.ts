import { pause } from "./patience.ts";
import type { IndiaMap, Snapshot } from "./publication";

/** The parts of a pointer that every reader needs. The whole pointer is kept. */
export type Pointer = Pick<Snapshot, "version" | "map_as_of">;

/**
 * An older publication is not shown. The data host keeps twelve publications, which is three hours at one every
 * 15 minutes. After that, parts that this browser has not loaded yet can be missing.
 */
export const keepFor = 3 * 3_600_000;
/** How long the newest publication may take before the last one is shown. */
export const lastAfter = 3_000;
const tryAgainAfter = 60_000;

const store = (name: string, value: unknown) => {
  try { localStorage.setItem(name, JSON.stringify(value)); } catch { /* The page works without it. */ }
};
function stored<T>(name: string) {
  try { return JSON.parse(localStorage.getItem(name) ?? "null") as T | null; } catch { return null; }
}

interface Kept { from: string; pointer: Pointer }
const nameOf = (page: string) => `fimra-last-${page}`;

/** Remember a publication after all the files that a page shows first have loaded. */
export function keepPublication(page: string, from: string, pointer: Pointer) {
  const known = lastPublication(page, from);
  if (known && Date.parse(known.map_as_of) > Date.parse(pointer.map_as_of)) return;
  store(nameOf(page), { from, pointer } satisfies Kept);
}

export function lastPublication(page: string, from: string, now = Date.now()) {
  const kept = stored<Kept>(nameOf(page));
  if (kept?.from !== from || !kept.pointer?.version) return undefined;
  return Math.abs(now - Date.parse(kept.pointer.map_as_of)) <= keepFor ? kept.pointer : undefined;
}

/** Wait until someone looks at the page. */
const inView = () => new Promise<void>(resolve => {
  if (!globalThis.document?.hidden) return resolve();
  document.addEventListener("visibilitychange", () => resolve(), { once: true });
});

async function keepTrying<T>(newest: Promise<T>, load: () => Promise<T>) {
  for (;;) {
    try { return await newest; } catch {
      await pause(tryAgainAfter);
      await inView();
      newest = load();
    }
  }
}

/** Publications that a page shows while it still looks for a newer one, by the time their data ends. */
const looking = new Map<string, Promise<boolean>>();
/** Tells later if there is newer data. Undefined when this is the newest. */
export const newerThan = (asOf: string) => looking.get(asOf);

/**
 * Load from the newest publication. When that is slow or fails, load from the last one that this browser
 * loaded in full, and go on trying. The caller then gets `newest` as well.
 */
export async function newestOrLast<T extends { pointer: Pointer }>(page: string, from: string,
  load: (last?: Pointer) => Promise<T>, keep = true): Promise<{ found: T; newest?: Promise<T> }> {
  const last = lastPublication(page, from);
  const loadNewest = async () => {
    const found = await load();
    if (keep) keepPublication(page, from, found.pointer);
    return found;
  };
  const newest = loadNewest();
  if (!last) return { found: await newest };
  const quick = await Promise.race([newest.catch(() => undefined), pause(lastAfter)]);
  if (quick) return { found: quick };
  const first = await Promise.any([newest.then(found => ({ found, old: false })), load(last).then(found => ({ found, old: true }))])
    .catch(async () => ({ found: await newest, old: false }));
  if (!first.old) return { found: first.found };
  const later = keepTrying(newest, loadNewest);
  looking.set(last.map_as_of, later.then(({ pointer }) => {
    looking.delete(last.map_as_of);
    return pointer.version !== last.version;
  }));
  return { found: first.found, newest: later };
}

const mapName = "fimra-india-map";
const mapFor = 7 * 24 * 3_600_000;

/** The site build puts its copy of the list in the pages with a map. */
function shipped() {
  try {
    const list = globalThis.document?.querySelector<HTMLMetaElement>(`meta[name=${mapName}]`)?.content;
    return list ? JSON.parse(list) as IndiaMap : undefined;
  } catch { return undefined; }
}

/**
 * The list of picture files for the map changes a few times a year. When it is slow, use the copy in this
 * browser, or else the copy in the page.
 */
export async function mapIndex(from: string, read: () => Promise<IndiaMap>) {
  const kept = stored<{ from: string; at: number; files: IndiaMap }>(mapName);
  const newest = read().then(files => {
    store(mapName, { from, at: Date.now(), files });
    return files;
  });
  const known = kept?.from === from && kept.files && Date.now() - kept.at <= mapFor ? kept.files : shipped();
  if (!known) return newest;
  return Promise.race([newest.catch(() => known), pause(1_000).then(() => known)]);
}
