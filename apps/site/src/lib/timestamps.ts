const zones = { IST: "Asia/Kolkata", UTC: "UTC" } as const;
export type Zone = keyof typeof zones;

const calendar = (timeZone: string) => new Intl.DateTimeFormat("en-IN", { timeZone, dateStyle: "medium" });
const clock = (timeZone: string) => new Intl.DateTimeFormat("en-IN", { timeZone, timeStyle: "short", hourCycle: "h23" });
const calendars = { IST: calendar(zones.IST), UTC: calendar(zones.UTC) };
const clocks = { IST: clock(zones.IST), UTC: clock(zones.UTC) };

export function timeLabel(date: string, zone: Zone = "IST") {
  const instant = new Date(date);
  return `${calendars[zone].format(instant)}, ${clocks[zone].format(instant)} ${zone}`;
}

/** The day and the clock time in India, for lists grouped by day. */
export function dayAndTime(date: string) {
  const instant = new Date(date);
  return [calendars.IST.format(instant), clocks.IST.format(instant)] as const;
}

const shortDay = new Intl.DateTimeFormat("en-IN", { timeZone: zones.IST, day: "numeric", month: "short" });
/** The day and the clock time in India without the year, for recent times in a narrow place. */
export const shortTime = (instant: Date) => `${shortDay.format(instant)}, ${clocks.IST.format(instant)}`;

export function snapshotLabel(date: string) {
  const instant = new Date(date);
  const utc = calendars.IST.format(instant) === calendars.UTC.format(instant)
    ? clocks.UTC.format(instant) + " UTC"
    : timeLabel(date, "UTC");
  return `${timeLabel(date)} · ${utc}`;
}

/** An archive day or month in UTC, and the same time in India. */
export function archiveTimes(date: string) {
  const start = new Date(date.length === 7 ? date + "-01" : date);
  const end = new Date(start);
  if (date.length === 7) end.setUTCMonth(end.getUTCMonth() + 1); else end.setUTCDate(end.getUTCDate() + 1);
  const last = new Date(+end - 86_400_000);
  return `${+last === +start ? calendars.UTC.format(start) : `${calendars.UTC.format(start)} to ${calendars.UTC.format(last)}`} in UTC. In India this is 05:30 on ${calendars.UTC.format(start)} to 05:30 on ${calendars.UTC.format(end)}.`;
}

/** The date in India, such as 2026-12-26. */
export const istDate = (time: number) => new Date(time + 19_800_000).toISOString().slice(0, 10);
export const plusDays = (date: string, days: number) => new Date(Date.parse(date) + days * 86_400_000).toISOString().slice(0, 10);
