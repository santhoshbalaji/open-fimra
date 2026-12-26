import { timeLabel } from "../lib/timestamps";

export function ago(date: string, now = Date.now()) {
  const hours = Math.floor(Math.max(0, now - Date.parse(date)) / 3_600_000);
  if (hours < 1) return "less than an hour ago";
  if (hours < 48) return `${hours} ${hours === 1 ? "hour" : "hours"} ago`;
  return `${Math.floor(hours / 24)} days ago`;
}

/** Show when the data ends. Say so plainly when it is old. */
export function showCutoff(line: HTMLElement, date: string, words = "Data as of") {
  const time = document.createElement("time");
  time.dateTime = date;
  time.textContent = timeLabel(date);
  line.replaceChildren(words + " ", time);
  if (Date.now() - Date.parse(date) > 2 * 3_600_000) line.append(`. This is ${ago(date).replace(" ago", " old")}.`);
}
