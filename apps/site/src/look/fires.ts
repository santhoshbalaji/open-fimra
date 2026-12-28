import { listFires } from "../lib/dossier/data";
import { dossierPublication } from "../lib/fire-map/config";
import { monthDays, newestFire, openMonths, type MonthSummary } from "../lib/fire-map/months";
import type { FireGroup } from "../lib/fire-map/publication";
import { formatCount } from "../lib/numbers";
import { largeMapHref, pageHref } from "../lib/pages";
import { pageAreas } from "../lib/portal/areas";
import { istDate, plusDays } from "../lib/portal/charts";
import { element } from "../lib/portal/dom";
import { loadPanel } from "../lib/portal/panels";
import { placeKey } from "../lib/portal/place-key";
import { shortTime } from "../lib/timestamps";
import { fireFilters, fireTotals, placeWords } from "./browse";
import { countDays, liveFires, matches, monthFires, partWords, type ListedFire } from "./fire-list";
import { byForestSurveyRule } from "./large-rule";
import { seenWords } from "./passes-time";
import { ago, showCutoff } from "./cutoff";
import { drawBig, fillPlaces, steps, timeChoice } from "./draw";
import { india, type Mark } from "./map/view";
import { marksPicture } from "./marks-picture";
import { times, type Time } from "./times";
import { monthHref, monthWords, sourceLine } from "./month";
import { dayOf, fireRows, firesAtOnce } from "./month-view";

/** The first of November before a date, in India. */
export function seasonStart(cutoff: string) {
  const [year, monthOfYear] = istDate(Date.parse(cutoff)).split("-").map(Number);
  return `${year - Number(monthOfYear < 11)}-11-01`;
}

/** The large possible fires of a month, with one small dot each. */
export const monthMarks = (fires: readonly ListedFire[]) => fires.flatMap(({ id, at, hotspots }): Mark[] =>
  at ? [{ count: Math.max(1, hotspots / 12), age: 3, group: { id, lon: at[0], lat: at[1] } as FireGroup }] : []);

export function firesBoard(board: HTMLElement) {
  const part = <T extends HTMLElement = HTMLElement>(name: string) => board.querySelector<T>(`[data-${name}]`)!;
  board.hidden = false;
  let tries = 0;
  void loadPanel(board, "fires", async content => {
    const reload = tries++ > 0;
    const areas = await pageAreas(dossierPublication);
    const months = await openMonths(areas.version).catch(() => null);
    /** The list of every fire is large, so a past month does not load it. */
    let kept: Promise<{ cutoff: string; fires: ListedFire[] }> | undefined;
    const live = () => kept ??= listFires(reload).then(({ items, asOf, updatedAt }) => {
      const cutoff = asOf ?? updatedAt;
      if (!cutoff || !Number.isFinite(Date.parse(cutoff))) throw new Error("The fire list has no time");
      return { cutoff, fires: liveFires(items, areas.index.states).sort(newestFire) };
    }).catch(error => { kept = undefined; throw error; });
    if (months?.has(location.hash.slice(1))) showCutoff(part("cutoff"), areas.index.as_of); else await live();

    const map = part<HTMLAnchorElement>("map"), source = sourceLine(part("cutoff")), form = part("filters"), problem = part("problem");
    const updatePicture = marksPicture(part("map-picture"), areas, { bounds: india, districts: false });
    const filters = fireFilters(form, areas, push => {
      const url = new URL(location.href);
      filters.write(url.searchParams);
      if (url.href !== location.href) history[push ? "pushState" : "replaceState"](null, "", url);
      draw();
    });
    const totals = fireTotals(part("totals"), areas, (state, district) => {
      void filters.pick(state, district);
      form.scrollIntoView({ block: "nearest" });
    });
    let turn = 0, draw = () => {};
    /** The page shows when the first list is there, so nothing moves. */
    let first: Promise<void> | undefined;
    let named = 0;
    let when: (fire: Pick<ListedFire, "id" | "first" | "last">) => string = () => "";
    const list = steps<ListedFire>(part("fire-list"), firesAtOnce, async rows => {
      const current = ++named, { state, district } = filters.chosen;
      const window = times.find(time => time.key === location.hash.slice(1))?.key;
      const filled = await fireRows(areas, rows, district ? "district" : state ? "state" : "india", when, window).catch(() => []);
      if (current === named) fillPlaces(part("fire-rows"), filled, false);
    });
    const chosenFires = (fires: readonly ListedFire[]) => fires.filter(fire => matches(fire, filters.chosen));
    /** Show the fires that are left after the filters, with the words for their time. */
    function show(fires: readonly ListedFire[], words: string, none: string, whole?: MonthSummary) {
      const place = placeWords(filters.chosen);
      drawBig(part("count"), formatCount(whole?.large_fires ?? fires.length));
      part("list-title").textContent = "S" + words.slice(1) + (place ? ` in ${place}` : "");
      list(fires);
      filters.lead(fires.length);
      part("none").hidden = fires.length > 0;
      part("none").textContent = `${none} A low number never means there is no fire.`;
      void totals.places(fires, filters.chosen, whole);
      problem.hidden = true;
      part("fire-list").hidden = part("totals").hidden = false;
      const key = location.hash.slice(1);
      const time = months?.has(key) || times.some(item => item.key === key) ? key : "24h";
      const { state, district } = filters.chosen;
      part<HTMLAnchorElement>("on-map").href = largeMapHref(time, state?.lgd_code, district?.lgd_code);
    }
    const failed = (retry: () => void) => {
      drawBig(part("count"), "–");
      part("unit").textContent = "";
      part("large").hidden = part("fire-list").hidden = part("totals").hidden = true;
      const again = element("button", "Try again", "more");
      again.type = "button";
      again.addEventListener("click", retry);
      problem.replaceChildren("Couldn’t load the fires. ", again);
      problem.hidden = false;
    };

    await filters.read(new URLSearchParams(location.search));
    const showTime = async (time: Time) => {
      const current = ++turn;
      source.today();
      let found: Awaited<ReturnType<typeof live>>;
      try { found = await live(); } catch { if (current === turn) failed(() => dispatchEvent(new Event("hashchange"))); return; }
      if (current !== turn) return;
      showCutoff(part("cutoff"), found.cutoff);
      const { cutoff, fires } = found, first = seasonStart(cutoff), last = istDate(Date.parse(cutoff));
      const start = time.key === "season" ? Date.parse(first + "T00:00:00+05:30") : Date.parse(cutoff) - time.days * 86_400_000;
      const recent = fires.filter(fire => Date.parse(fire.last) >= start);
      const words = time.key === "season" ? "seen this season" : `seen in the ${time.words}`;
      when = fire => `${(fire as ListedFire).large ? "Large · " : ""}${seenWords(fire, ago(fire.last))}`;
      part("order-words").textContent = "Newest first.";
      draw = () => {
        const seen = chosenFires(recent), large = seen.filter(fire => fire.large), place = placeWords(filters.chosen);
        show(seen, words, "No tracked fires in this time.");
        part("unit").textContent = `${seen.length === 1 ? "possible fire" : "possible fires"}${place ? ` in ${place}` : ""} ${words}`;
        part("meaning").textContent = `Not confirmed. ${byForestSurveyRule(areas.version) ? "Each one is large or was seen in two satellite passes or more." : "At least two satellite passes saw each one."}`;
        const note = part("large");
        note.replaceChildren(element("b", `${formatCount(large.length)} ${large.length === 1 ? "is" : "are"} large`), ".");
        note.hidden = !large.length;
        const days = countDays(chosenFires(fires).map(fire => fire.first), first, last);
        totals.days({ title: "First seen each day this season", days, first: "1 Nov", last: "Today so far", running: true,
          note: `${formatCount(days.reduce((sum, [, count]) => sum + count, 0))} possible fires first seen since 1 November.`,
          subject: "Possible fires first seen each day", since: "since 1 November" }, time.days);
        map.href = pageHref("map") + (time.key === "24h" ? "" : `?window=${time.key}`) + (filters.chosen.state ? `#place=${placeKey(filters.chosen.district ?? filters.chosen.state)}` : "");
        const ids = new Set(seen.map(fire => fire.id));
        updatePicture.show(time, map.href, group => ids.has(group.event ?? ""));
      };
      draw();
    };
    const showMonth = async (key: string) => {
      const current = ++turn;
      void source.month(months!, key);
      try {
        let { fires: inMonth, summary, whole } = await monthFires(months!, key, filters.chosen);
        if (current !== turn) return;
        const words = `last seen in ${monthWords(months!, key)}`;
        when = fire => seenWords(fire, shortTime(new Date(fire.last)));
        const drawMonth = () => {
          const seen = chosenFires(inMonth), place = placeWords(filters.chosen), number = whole?.large_fires ?? seen.length;
          show(seen, words, "No large fires in this month and place.", whole);
          part("order-words").textContent = whole ? partWords(seen.length, number) : "Biggest first.";
          part("list-title").textContent = `Large possible fires ${words}${place ? ` in ${place}` : ""}`;
          part("unit").textContent = `large possible ${number === 1 ? "fire" : "fires"}${place ? ` in ${place}` : ""} ${words}`;
          part("meaning").textContent = "Not confirmed. Past months list large fires only, not every fire.";
          part("large").hidden = true;
          const first = summary.first_day, last = plusDays(first, summary.days.length - 1);
          const days = whole ? monthDays({ first_day: first, days: whole.large_days }) : countDays(seen.map(fire => fire.last), first, last);
          totals.days({ title: "Last seen each day", days, first: dayOf(first), last: summary.until ? "Today so far" : dayOf(last), running: Boolean(summary.until),
            note: "Each large fire counts once, on the day that a satellite last saw it.", subject: "Large possible fires last seen each day", since: `in ${monthWords(months!, key)}` });
          map.href = monthHref("map", key) + (filters.chosen.state ? `#place=${placeKey(filters.chosen.district ?? filters.chosen.state)}` : "");
          updatePicture.fires(monthMarks(seen), "Large possible fire", map.href);
        };
        // Another state has a file of its own.
        draw = () => void monthFires(months!, key, filters.chosen).then(found => {
          if (current !== turn) return;
          ({ fires: inMonth, summary, whole } = found);
          drawMonth();
        }).catch(() => { if (current === turn) failed(draw); });
        drawMonth();
      } catch { if (current === turn) failed(() => dispatchEvent(new Event("hashchange"))); }
    };
    timeChoice(content, time => { const shown = showTime(time); first ??= shown; }, { months, show: key => { const shown = showMonth(key); first ??= shown; } });
    await first;
    addEventListener("popstate", async () => { if (await filters.read(new URLSearchParams(location.search))) draw(); });
  });
}
