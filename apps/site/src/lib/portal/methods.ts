import { feedState, lastSuccessfulPoll, newestObservation } from "../fire-map/feed-status";
import { publicSources, type Freshness, type Source } from "../fire-map/publication";

function ageMinutes(date: string | undefined, now: number) {
  return date ? Math.max(0, Math.floor((now - Date.parse(date)) / 60_000)) : null;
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
