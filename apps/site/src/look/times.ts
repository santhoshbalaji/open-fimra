export const times = [
  { key: "24h", label: "24 hours", period: "last_24h", days: 1, words: "last 24 hours" },
  { key: "7d", label: "7 days", period: "last_7d", days: 7, words: "last 7 days" },
  { key: "season", label: "Season", period: "season_to_date", days: Infinity, words: "this season" },
] as const;
export type Time = typeof times[number];
