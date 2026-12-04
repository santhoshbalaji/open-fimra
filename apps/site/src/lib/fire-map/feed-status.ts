import { hour, type Feed } from "./publication";

export const feedLabels = {
  current: "Current",
  delayed: "Delayed",
  archive: "Archive",
  disabled: "Not enabled",
  unreported: "No report",
  retired: "Retired",
  unavailable: "Status unavailable",
};
export type FeedState = keyof typeof feedLabels;

export const feedIcons: Record<FeedState, string> = {
  current: "✓",
  delayed: "▲",
  archive: "■",
  disabled: "⊘",
  unreported: "○",
  retired: "■",
  unavailable: "○",
};

export function feedState(feeds: Feed[], enabled?: boolean): FeedState {
  if (enabled === false) return "disabled";
  const polls = feeds.filter(feed => feed.kind === "poll");
  if (!polls.length) return feeds.length && enabled === undefined ? "archive" : "unreported";
  if (polls.some(feed => feed.status === "failed" || feed.last_success_at &&
    Date.now() - Date.parse(feed.last_success_at) >= 6 * hour)) return "delayed";
  return polls.some(feed => feed.status === "succeeded") ? "current" : "unreported";
}

function newestTime(feeds: Feed[], key: "newest_observation_at" | "last_success_at") {
  return feeds.map(feed => feed[key])
    .filter((date): date is string => typeof date === "string" && Number.isFinite(Date.parse(date)))
    .sort((a, b) => Date.parse(b) - Date.parse(a))[0];
}

export const newestObservation = (feeds: Feed[]) => newestTime(feeds, "newest_observation_at");
export const lastSuccessfulPoll = (feeds: Feed[]) =>
  newestTime(feeds.filter(feed => feed.kind === "poll"), "last_success_at");
