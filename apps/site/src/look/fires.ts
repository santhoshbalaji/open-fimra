import { dossierPublication } from "../lib/fire-map/config";
import { biggestFire, monthDays, newestFire, openMonths, type MonthSummary } from "../lib/fire-map/months";
import { formatCount } from "../lib/numbers";
import { firePageHref } from "../lib/pages";
import { mapHref } from "./number-links";
import { displayPlace, pageAreas } from "../lib/portal/areas";
import { istDate, seasonLabel } from "../lib/portal/charts";
import { element } from "../lib/portal/dom";
import { loadPanel } from "../lib/portal/panels";
import { shortTime } from "../lib/timestamps";
import { fireFilters, fireTotals, placeWords } from "./browse";
import { inWindow, seasonOf, windowStart, countDays, matches, monthFires, partWords, type ListedFire } from "./fire-list";
import { fireDirectory } from "./large-directory";
import { byForestSurveyRule, showRule } from "./large-rule";
import { seenOver } from "./passes-time";
import { ago, showCutoff } from "./cutoff";
import { choice, drawBig, peakDay, steps, timeChoice } from "./draw";
import { times, type Time } from "./times";
import { keepMonthRoom, monthWords, sourceLine } from "./month";
import { dayOf, fireRows, firesAtOnce } from "./month-numbers";
import { linkTable } from "./rows";

export function firesBoard(board: HTMLElement) {
  const part = <T extends HTMLElement = HTMLElement>(name: string) => board.querySelector<T>(`[data-${name}]`)!;
  board.hidden = false;
  keepMonthRoom(board);
  let tries = 0;
  void loadPanel(board, "fires", async () => {
    const reload = tries++ > 0;
    const areas = await pageAreas(dossierPublication);
    showRule(board, areas.version);
    const months = await openMonths(areas.version).catch(() => null);
    let kept: ReturnType<typeof fireDirectory> | undefined;
    const live = () => kept ??= fireDirectory(areas.index.states, reload).catch(error => { kept = undefined; throw error; });
    if (months?.has(location.hash.slice(1))) showCutoff(part("cutoff"), areas.index.as_of);
    else await live();

    const map = part<HTMLAnchorElement>("map"), source = sourceLine(part("cutoff")), form = part("filters");
    const toggle = part("filter-toggle"), fields = part("filter-fields"), phone = matchMedia("(width < 960px)");
    const switcher = part<HTMLButtonElement>("large-only");
    const showFields = () => {
      fields.hidden = phone.matches && toggle.getAttribute("aria-expanded") !== "true";
    };
    toggle.addEventListener("click", () => {
      toggle.setAttribute("aria-expanded", String(fields.hidden));
      showFields();
    });
    phone.addEventListener("change", showFields);
    showFields();

    let time: Time = times[0], month: string | undefined, large = false, year: number | undefined;
    let order = "new", ordered = false, turn = 0, named = 0;
    let cutoff = 0;
    const emptyNext = part<HTMLButtonElement>("empty-next");
    const filters = fireFilters(form, areas, writeAddress);
    function writeAddress(push: boolean) {
      const url = new URL(location.href);
      filters.write(url.searchParams);
      if (large) url.searchParams.set("large", "1"); else url.searchParams.delete("large");
      if (url.href !== location.href) history[push ? "pushState" : "replaceState"](null, "", url);
      void draw();
    }
    const totals = fireTotals(part("totals"), areas, (state, district) => {
      void filters.pick(state, district).then(() => {
        const target = fields.hidden ? toggle : part("filter-state");
        target.focus();
      });
    });
    const showOrder = choice(part("order"), value => { order = value; ordered = true; void draw(); });
    switcher.addEventListener("click", () => {
      large = !large;
      writeAddress(true);
    });
    const read = async () => {
      const query = new URLSearchParams(location.search), asked = query.get("season") ?? "";
      large = query.get("large") === "1";
      year = /^\d{4}$/.test(asked) ? Number(asked) : undefined;
      return filters.read(query);
    };

    const list = steps<ListedFire>(part("fire-list"), firesAtOnce, async rows => {
      const current = ++named, { state, district } = filters.chosen, window = month ?? time.key;
      const when = (fire: ListedFire) => month || Date.parse(fire.last) < cutoff - 14 * 86_400_000
        ? shortTime(new Date(fire.last)) : ago(fire.last);
      const filled = await fireRows(areas, rows, district ? "district" : state ? "state" : "india", fire =>
        [fire.large && "Large", seenOver(fire.first, fire.last)].filter(Boolean).join(" · "), window).catch(() => []);
      if (current !== named) return;
      const grid = linkTable("The fires", [district ? "Last seen" : "Place", "Hotspots", "Last seen"], filled.map(({ label, detail }, i) => {
        const fire = rows[i];
        const last = when(fire);
        const where = [district && displayPlace(district.name), district && fire.large && "Large"].filter(Boolean).join(" · ");
        return {
          label: district ? last : label, detail: district ? [where, `First seen ${shortTime(new Date(fire.first))}`].filter(Boolean).join(" · ") : detail,
          href: firePageHref(fire.id, { window, large: large || Boolean(month), state: state?.lgd_code ?? fire.state,
            district: district?.lgd_code ?? fire.district, ...(month && { month }) }),
          cells: [fire.hotspots, last],
        };
      }), [1]);
      if (district) grid.classList.add("in-district");
      for (const [i, name] of [...grid.querySelectorAll("tbody small")].entries()) {
        if (!district) {
          const row = rows[i], compact = [!state && displayPlace(row.stateName ?? areas.index.states.find(place => place.lgd_code === row.state)?.name ?? ""),
            row.large && "Large", when(row)].filter(Boolean).join(" · ");
          name.replaceChildren(element("span", name.textContent ?? "", "wide-detail"), element("span", compact, "compact"));
        }
      }
      part("fire-rows").replaceChildren(...rows.length ? [grid] : []);
    });

    async function draw() {
      const current = ++turn;
      const chosen = { ...filters.chosen }, { state, district, find } = chosen;
      switcher.setAttribute("aria-checked", String(large || Boolean(month)));
      switcher.disabled = Boolean(month);
      const key = month;
      try {
        let fires: ListedFire[], first: string, last: string, words: string, windowWords: string, whole: MonthSummary | undefined;
        let running = true, recent: number | undefined;
        if (key) {
          const archive = await monthFires(months!, key, chosen, order === "new");
          ({ fires, whole } = archive);
          ({ first_day: first, last_day: last } = archive.summary);
          running = Boolean(archive.summary.until);
          windowWords = monthWords(months!, key);
          words = `last seen in ${windowWords}`;
        } else {
          const data = await live();
          if (current !== turn) return;
          cutoff = data.cutoff;
          showCutoff(part("cutoff"), data.date);
          const currentYear = seasonOf(cutoff);
          const season = time.key === "season" && year && year < currentYear ? year : undefined;
          running = !season;
          first = istDate(windowStart(cutoff, time, season));
          last = season ? `${season + 1}-06-30` : istDate(cutoff);
          windowWords = season ? seasonLabel(season) : time.key === "season" ? "This season" : `Last ${time.label}`;
          words = time.key === "season" ? season ? `in ${windowWords}` : "this season" : `in ${time.label}`;
          fires = inWindow(data, time, season);
        }
        if (current !== turn) return;
        const seen = fires.filter(fire => matches(fire, chosen) && (!large || fire.large));
        const count = whole?.large_fires ?? seen.length;
        const largeFires = seen.filter(fire => fire.large);
        const largeCount = whole?.large_fires ?? largeFires.length;
        if (!key && running && time.key === "season") {
          recent = largeFires.filter(fire => cutoff - Date.parse(fire.last) <= 3 * 86_400_000).length;
        }
        drawBig(part("count"), formatCount(count));
        part("unit").textContent = `${key || large ? "large " : ""}possible ${count === 1 ? "fire" : "fires"} ${words}`;
        const place = placeWords(chosen);
        part("filter-place").textContent = place;
        part("filter-place").hidden = !place;
        const seenLately = recent === undefined ? "" : `Seen in the last 3 days: ${formatCount(recent)}.`;
        part("meaning").textContent = key ? "Not confirmed. Past months list large fires only, not every fire."
          : large ? `Not confirmed. ${seenLately}`.trim()
          : `Not confirmed. ${byForestSurveyRule(areas.version) ? "Each one is large or was seen in two satellite passes or more." : "At least two satellite passes saw each one."}`;
        drawBig(part("large"), formatCount(largeCount));
        part("large-window").textContent = windowWords;
        part("recent").textContent = seenLately;
        // A list of large fires alone has the same number in the first place.
        part("large").parentElement!.hidden = large || Boolean(key);
        part("part-note").textContent = whole ? partWords(seen.length, count) : "";
        part("table-note").hidden = !seen.length;
        part("none").hidden = Boolean(seen.length);
        const filtered = Boolean(state || find || large && !key);
        emptyNext.hidden = Boolean(key) && !filtered;
        emptyNext.textContent = filtered ? "Clear filters" : time.key === "7d" ? "See this season" : "See the last 7 days";
        emptyNext.onclick = () => {
          if (filtered) {
            large = false;
            part<HTMLInputElement>("filter-find").value = filters.chosen.find = "";
            void filters.pick().then(() => (fields.hidden ? toggle : part("filter-state")).focus());
          } else {
            const tab = board.querySelector<HTMLButtonElement>(`[data-times] button[value="${time.key === "7d" ? "season" : "7d"}"]`)!;
            tab.click();
            tab.focus();
          }
        };
        const rows = list(seen.sort(order === "new" && !whole ? newestFire : biggestFire));
        filters.lead(seen.length);
        const places = totals.places(seen, chosen, whole);
        part("by-place-help").textContent = `Choose a ${state ? "district" : "state"} to filter this list.`;
        const days = whole ? monthDays({ first_day: first, days: whole.large_days }) : countDays(seen.map(fire => fire.last), first, last);
        totals.days({ title: "Last seen each day", days, first: dayOf(first), last: running ? "Today so far" : dayOf(last), running,
          note: "Each fire counts once, on the day that a satellite last saw it.", subject: "Possible fires last seen each day", since: words });
        peakDay(part("day-peak"), days);
        const labelled = days.length > 1 && days.length <= 8;
        part("day-counts").hidden = part("day-dates").hidden = !labelled;
        part("day-ends").hidden = labelled;
        if (labelled) {
          part("day-counts").replaceChildren(...days.map(([, count]) => element("span", formatCount(count))));
          part("day-dates").replaceChildren(...days.map(([day]) => element("span", String(Number(day.slice(8))))));
        }
        map.href = mapHref({ window: key ?? time.key, large: large || Boolean(key), state: state?.lgd_code, district: district?.lgd_code,
          find, season: time.key === "season" && !key ? year : undefined });
        await Promise.all([rows, places]);
        if (current !== turn) return;
        part("problem").hidden = true;
        part("summary").hidden = part("results").hidden = false;
      } catch {
        if (current !== turn) return;
        part("summary").hidden = part("results").hidden = true;
        part("problem").hidden = false;
      }
    }

    await read();
    let first: Promise<void> | undefined;
    timeChoice(board, next => {
      time = next;
      month = undefined;
      if (!ordered) showOrder(order = "new");
      source.today();
      const shown = draw();
      first ??= shown;
    }, { months, show: key => {
      month = key;
      if (!ordered) showOrder(order = "big");
      void source.month(months!, key);
      const shown = draw();
      first ??= shown;
    } });
    await first;
    delete part("times-room").dataset.waiting;
    addEventListener("popstate", async () => { if (await read()) void draw(); });
    part("retry").addEventListener("click", () => void draw());
  });
}
