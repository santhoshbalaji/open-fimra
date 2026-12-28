import { dossierPublication } from "../lib/fire-map/config";
import { feedLabels } from "../lib/fire-map/feed-status";
import { pagePublication, publicSources, recurrenceCoverageLabel } from "../lib/fire-map/publication";
import { sourceLabels } from "../lib/map-symbols";
import { table } from "../lib/portal/dom";
import { feedAges } from "../lib/portal/methods";
import { loadPanel } from "../lib/portal/panels";
import { timeLabel } from "../lib/timestamps";
import { showRule } from "./large-rule";

/** Open the row a link points to. Load its data only when it is opened. */
export function aboutPage() {
  void pagePublication(dossierPublication).then(version => showRule(document, version), () => { /* The older words stay. */ });
  const feeds = document.querySelector<HTMLDetailsElement>("[data-feeds]")!;
  const recurrence = document.querySelector<HTMLDetailsElement>("[data-recurrence]");
  const endpoint = feeds.dataset.feeds!;
  const whenOpened = (row: HTMLDetailsElement, load: () => void) => {
    const start = () => { if (row.open) { row.removeEventListener("toggle", start); load(); } };
    row.addEventListener("toggle", start);
  };
  whenOpened(feeds, () => void loadPanel(feeds, "feeds", async content => {
    const freshness = await (await pagePublication(endpoint)).freshness();
    const time = (date?: string) => date ? timeLabel(date) : "Not reported";
    content.replaceChildren(table("Feeds", ["Feed", "Status", "Last checked", "Newest detection"],
      feedAges(freshness).feeds.map(feed => [sourceLabels[publicSources[feed.source]], feedLabels[feed.state], time(feed.poll), time(feed.observation)]),
      [], { visuallyHideCaption: true }));
  }));
  if (recurrence) whenOpened(recurrence, async () => {
    const line = recurrence.querySelector("[data-recurrence-methods]")!;
    try {
      const { index } = await (await pagePublication(endpoint)).recurrence();
      line.textContent = recurrenceCoverageLabel(index.coverage);
    } catch {
      line.textContent = "Couldn’t load recurrence coverage.";
    }
  });
  const openTarget = () => {
    const target = location.hash.length > 1 ? document.getElementById(location.hash.slice(1)) : null;
    if (target instanceof HTMLDetailsElement) {
      target.open = true;
      target.scrollIntoView();
    }
  };
  addEventListener("hashchange", openTarget);
  openTarget();
}
