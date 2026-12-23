import type { Forecast } from "../lib/fire-map/publication";
import { formatCount } from "../lib/numbers";
import { element, table } from "../lib/portal/dom";
import { timeLabel } from "../lib/timestamps";
import { directions } from "./numbers";

const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" });
const dayName = new Intl.DateTimeFormat("en-IN", { timeZone: "UTC", weekday: "short", day: "numeric", month: "short" });

/** Show the weather of the next days at one place, with a column for each day. */
export function showForecast(section: HTMLElement, forecast: Forecast | null) {
  const now = today.format(new Date());
  const days = forecast?.days.filter(day => day.date >= now) ?? [];
  section.hidden = !days.length;
  if (!forecast || !days.length) return;
  const wind = ({ wind_max_km_h: speed, wind_from_deg: from, gust_max_km_h: gust }: typeof days[number]) => {
    const cell = element("span", `${speed} km/h`);
    if (speed) cell.append(element("small", `from ${directions(from, 0)}`));
    if (gust > speed) cell.append(element("small", `gusts ${gust} km/h`));
    return cell;
  };
  const rows: [string, (day: typeof days[number]) => string | HTMLElement][] = [
    ["Highest temperature", day => `${day.temperature_max_c} °C`],
    ["Lowest humidity", day => `${day.rh_min_pct}%`],
    ["Strongest wind", wind],
    ["Rain", day => day.rain_mm ? `${formatCount(day.rain_mm)} mm` : "None"],
  ];
  const grid = table("Weather in the next days", ["Day", ...days.map(({ date }) => date === now ? "Today" : dayName.format(new Date(date)))],
    rows.map(([name, value]) => [name, ...days.map(value)]), [], { visuallyHideCaption: true });
  grid.classList.add("ahead");
  section.querySelector("[data-forecast-table]")!.replaceChildren(grid);
  section.querySelector("[data-forecast-source]")!.textContent =
    `Source: NOAA GFS weather model, run of ${timeLabel(forecast.cycle_at)}. The model sees an area about 25 km wide. Rain is for the whole day, the rest for the daytime.`;
}
