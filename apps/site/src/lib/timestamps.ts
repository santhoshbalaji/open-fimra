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
