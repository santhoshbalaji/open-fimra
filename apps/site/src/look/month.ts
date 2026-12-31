import { archiveSeasonYear, type ArchiveSeason } from "../lib/fire-map/archive-seasons";
import { isMonth, monthName, type MonthRow, type Months } from "../lib/fire-map/months";
import { pageHref } from "../lib/pages";
import { dateLabel, istDate } from "../lib/portal/charts";
import { timeLabel } from "../lib/timestamps";

export interface ArchiveChoices {
  months: { rows: readonly Pick<MonthRow, "month" | "until">[]; has: (key: string) => boolean } | null;
  seasons?: readonly ArchiveSeason[];
}

/** A month that is not over says so. */
export const monthWords = (months: NonNullable<ArchiveChoices["months"]>, key: string) =>
  monthName(key) + (months.rows.find(row => row.month === key)?.until ? " so far" : "");

/** Which days the numbers of a month hold. */
export function monthSpan({ first_day, last_day, until }: { first_day: string; last_day: string; until: string | null }) {
  return until ? `Data to ${timeLabel(until)}` : `${dateLabel(first_day)} to ${dateLabel(last_day)}, in Indian time`;
}

/** The address of a page with the month chosen. */
export const monthHref = (page: "map" | "places" | "season" | "dossier" | "data", key?: string) => pageHref(page)
  + (!key ? "" : page === "map" ? `?window=${key}` : page === "data" ? `?month=${key}` : `#${key}`);

const carriers = ["map", "places", "season", "dossier"] as const;
/** Let the main links and the search keep the chosen month. */
export function carryMonth(key?: string) {
  const root = document.documentElement;
  if (key) root.dataset.month = key; else delete root.dataset.month;
  for (const link of document.querySelectorAll<HTMLAnchorElement>("header nav a")) {
    link.dataset.plain ??= link.getAttribute("href")!;
    const page = carriers.find(name => pageHref(name) === link.dataset.plain);
    link.href = page ? monthHref(page, key) : link.dataset.plain;
  }
}

/** The choice of a month beside the other times, and the line that says a month is chosen. */
export function monthChoice(host: HTMLElement, choose: (month?: string) => void,
  initialSeasons: ArchiveChoices["seasons"] = []) {
  const part = <T extends HTMLElement = HTMLElement>(name: string) => host.querySelector<T>(`[data-${name}]`)!;
  const room = part("month-pick"), pick = part<HTMLSelectElement>("month"), bar = part("archive"), missing = part("no-month");
  const today = part("today"), archiveLabel = bar.querySelector("b")!;
  const monthOption = pick.options[0].text;
  let months: ArchiveChoices["months"] = null;
  let seasons = initialSeasons;
  pick.addEventListener("change", () => choose(pick.value || undefined));
  today.addEventListener("click", () => {
    choose();
    // The button is gone, so the focus goes back to the choice of time.
    (host.querySelector<HTMLElement>("[data-times] button[aria-pressed=true]") ?? pick).focus();
  });
  return {
    fill(next: ArchiveChoices["months"], nextSeasons = initialSeasons) {
      months = next;
      seasons = nextSeasons;
      room.hidden = !seasons.length && !months?.rows.length;
      const label = seasons.length ? "Past" : monthOption;
      room.toggleAttribute("data-past-seasons", Boolean(seasons.length));
      room.querySelector("span")!.textContent = seasons.length ? label : "Month";
      pick.replaceChildren(new Option(label, ""), ...seasons.map(({ key, label }) => new Option(label, key)),
        ...(months?.rows ?? []).map(({ month }) => new Option(monthWords(months!, month), month)));
    },
    /** Show the chosen month. An address can also name a month without files. */
    show(key: string | undefined, wanted = key) {
      pick.value = key ?? "";
      key = pick.value || undefined;
      room.toggleAttribute("data-chosen", Boolean(key));
      bar.hidden = !key;
      const season = seasons.find(season => season.key === key);
      archiveLabel.textContent = season ? "Past season" : "Archive";
      today.textContent = season ? "Back to 24 hours" : "Back to today";
      part("archive-words").textContent = season?.span ?? (key && months ? monthWords(months, key) : "");
      missing.hidden = Boolean(key) || !(isMonth(wanted) || archiveSeasonYear(wanted));
      missing.textContent = missing.hidden ? "" : archiveSeasonYear(wanted) ? "Numbers are unavailable for this past season."
        : months ? `We have no numbers for ${monthName(wanted!)}.` : "Past months are not available now.";
      if (season) document.documentElement.dataset.archiveSeason = season.key;
      else delete document.documentElement.dataset.archiveSeason;
      carryMonth(season ? undefined : key);
    },
  };
}

/** While a page loads, its choice of time is there but not visible. An address with a month needs a second line of room. */
export function keepMonthRoom(host: HTMLElement) {
  const key = location.hash.slice(1), part = (name: string) => host.querySelector<HTMLElement>(`[data-${name}]`)!;
  part("month-pick").hidden = false;
  // The longest choice decides the width, and so where the row breaks.
  part("month").append(new Option(`${monthName(istDate(Date.now()).slice(0, 7))} so far`));
  if (!isMonth(key)) return;
  part("month-pick").dataset.chosen = "";
  part("month").append(new Option(monthName(key), key, true, true));
  part("archive").hidden = false;
  part("archive-words").textContent = monthName(key);
}

/** The line under the name of a page says which data it shows. */
export function sourceLine(line: HTMLElement) {
  let kept: Node[] | undefined;
  return {
    today() {
      if (kept) line.replaceChildren(...kept);
      kept = undefined;
    },
    async month(months: Months, key: string) {
      kept ??= [...line.childNodes];
      line.textContent = monthWords(months, key);
      const summary = await months.month(key).catch(() => null);
      if (summary && kept && document.documentElement.dataset.month === key) line.textContent = monthSpan(summary);
    },
  };
}
