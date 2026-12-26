import { newerThan } from "../lib/fire-map/last-publication.ts";
import { timeLabel } from "../lib/timestamps.ts";

export function ago(date: string, now = Date.now()) {
  const hours = Math.floor(Math.max(0, now - Date.parse(date)) / 3_600_000);
  if (hours < 1) return "less than an hour ago";
  if (hours < 48) return `${hours} ${hours === 1 ? "hour" : "hours"} ago`;
  return `${Math.floor(hours / 24)} days ago`;
}

/** Said beside the time of a publication that may not be the newest. */
export const lookingWords = "Still looking for newer data.";

/** Show when the data ends. Say so plainly when it is old, or when a newer publication has not come yet. */
export function showCutoff(line: HTMLElement, date: string, words = "Data as of") {
  const time = document.createElement("time");
  time.dateTime = date;
  time.textContent = timeLabel(date);
  line.replaceChildren(words + " ", time);
  const newer = newerThan(date), old = `This is ${ago(date).replace(" ago", " old")}.`;
  if (!newer) {
    if (Date.now() - Date.parse(date) > 2 * 3_600_000) line.append(`. ${old}`);
    return;
  }
  line.append(`. ${lookingWords} ${old}`);
  void newer.then(found => {
    if (!line.contains(time)) return;
    if (!found) return showCutoff(line, date, words);
    // The files are in this browser now, so the page comes back at once.
    const again = document.createElement("button");
    again.type = "button";
    again.className = "newer";
    again.textContent = "Show newer data";
    again.addEventListener("click", () => location.reload());
    line.replaceChildren(words + " ", time, ". ", again);
  });
}
