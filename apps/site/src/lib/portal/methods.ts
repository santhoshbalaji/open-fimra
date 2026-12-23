import { setStatusTone } from "../../components/ui/icons";
import { feedIcon, feedTone, feedLabels, feedState, lastSuccessfulPoll, newestObservation } from "../fire-map/feed-status";
import { pagePublication, publicSources, recurrenceCoverageLabel, type Freshness, type Source } from "../fire-map/publication";
import { sourceLabels } from "../map-symbols";
import { snapshotLabel } from "../timestamps";
import { tableFallback } from "./dom";
import { publishCutoff } from "./panels";

function ageMinutes(date: string | undefined, now: number) {
  return date ? Math.max(0, Math.floor((now - Date.parse(date)) / 60_000)) : null;
}

function ageLabel(minutes: number | null) {
  if (minutes === null) return "Unreported";
  if (minutes < 1) return "<1 min ago";
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor(minutes / 60) % 24;
  if (days) return `${days} d ${hours} h ago`;
  return hours ? `${hours} h ${minutes % 60} min ago` : `${minutes} min ago`;
}

function stageTime(panel: HTMLElement, stage: string, date?: string) {
  if (!date || !Number.isFinite(Date.parse(date))) return;
  const time = panel.querySelector<HTMLTimeElement>(`[data-stage=${stage}] time`)!;
  time.dateTime = date;
  time.textContent = snapshotLabel(date);
  time.hidden = false;
  time.nextElementSibling!.setAttribute("hidden", "");
}

/** The last check and the newest detection of each source. */
export function feedAges(freshness: Freshness) {
  const polls = freshness.feeds.filter(feed => feed.kind === "poll" && freshness.enabled_sources?.[feed.source] !== false);
  const now = Date.now();
  const feeds = (Object.keys(publicSources) as Source[]).map(source => {
    const reports = polls.filter(feed => feed.source === source);
    const poll = lastSuccessfulPoll(reports);
    const observation = newestObservation(reports);
    return {
      source, poll, observation, pollAge: ageMinutes(poll, now), observationAge: ageMinutes(observation, now),
      state: feedState(freshness.feeds.filter(feed => feed.source === source), freshness.enabled_sources?.[source]),
    };
  });
  return { polls, feeds };
}

function showAges(panel: HTMLElement, freshness: Freshness) {
  const { polls, feeds } = feedAges(freshness);
  for (const feed of feeds) {
    const row = panel.querySelector<HTMLElement>(`[data-timing-source=${feed.source}]`)!;
    row.dataset.feedState = feed.state;
    setStatusTone(row.querySelector(".status-pill")!, feedTone(feed.state), feedIcon(feed.state));
    row.querySelector("[data-feed-label]")!.textContent = feedLabels[feed.state];
    if (feed.state === "disabled" || feed.state === "archive") continue;
    for (const [id, age] of [
      ["poll", feed.pollAge], ["observation", feed.observationAge],
    ] as const) {
      const line = row.querySelector<HTMLElement>(`[data-age=${id}]`)!;
      line.querySelector("[data-age-value]")!.textContent = ageLabel(age);
    }
    row.querySelector("dl")!.hidden = false;
  }
  panel.querySelector<HTMLElement>("[data-timing-feeds]")!.hidden = false;
  panel.querySelector("[data-timing-table]")!.replaceChildren(tableFallback("Feed status and timestamps",
    ["Feed", "Status", "Last successful poll", "Newest observation"],
    feeds.map(feed => [
      sourceLabels[publicSources[feed.source]], feedLabels[feed.state],
      feed.poll ? snapshotLabel(feed.poll) : "Unreported",
      feed.observation ? snapshotLabel(feed.observation) : "Unreported",
    ]),
  ));
  stageTime(panel, "satellite", newestObservation(polls));
  stageTime(panel, "feed", freshness.as_of);
  stageTime(panel, "poll", lastSuccessfulPoll(polls));
}

export async function loadMethods(panel: HTMLElement, endpoint: string) {
  const loading = panel.querySelector<HTMLElement>("[data-methods-loading]")!;
  const error = panel.querySelector<HTMLElement>("[data-methods-error]")!;
  const recurrence = panel.querySelector("[data-recurrence-methods]");
  const feedNote = panel.querySelector("[data-timing-note]")!;
  let cutoffShown = false;
  async function showMethods() {
    loading.hidden = false;
    error.hidden = true;
    feedNote.textContent = "Loading feed times…";
    if (recurrence) recurrence.textContent = "Loading recurrence coverage…";
    try {
      const version = await pagePublication(endpoint);
      if (!cutoffShown) {
        publishCutoff(panel.closest("main")!, version.snapshot.map_as_of);
        cutoffShown = true;
      }
      stageTime(panel, "publish", version.snapshot.generated_at);
      stageTime(panel, "enrichment", version.snapshot.map_as_of);
      await Promise.allSettled([
        version.freshness().then(freshness => {
          showAges(panel, freshness);
          feedNote.textContent = "";
        }).catch(() => { feedNote.textContent = "Couldn’t load feed times."; }),
        recurrence && version.recurrence().then(({ index }) => {
          recurrence.textContent = recurrenceCoverageLabel(index.coverage);
        }).catch(() => { recurrence.textContent = "Couldn’t load recurrence coverage."; }),
      ]);
    } catch {
      error.hidden = false;
      feedNote.textContent = "Couldn’t load feed times.";
      if (recurrence) recurrence.textContent = "Couldn’t load recurrence coverage.";
    } finally {
      loading.hidden = true;
    }
  }
  error.querySelector("[data-async-retry]")!.addEventListener("click", () => void showMethods());
  await showMethods();
}
