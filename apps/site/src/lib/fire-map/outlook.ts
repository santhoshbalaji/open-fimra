export const outlookColours = ["#e4e1eb", "#c7c1d8", "#a69bc2", "#8174a6", "#615187", "#403161"];
export const outlookClasses = ["Low", "Moderate", "High", "Very high", "Extreme", "Very extreme"];
export const outlookRanges = ["< 11.2", "11.2–<21.3", "21.3–<38", "38–<50", "50–70", "> 70"];

export interface OutlookAttribution { credit: string; url: string; license_url: string; terms: string }
export interface OutlookDay { valid_at: string; tiles: string }
export interface AvailableOutlook {
  schema_version: 1;
  status: "available";
  model_run_at: string;
  issued_at: string;
  retrieved_at: string;
  expires_at: string;
  grid_degrees: number;
  days: OutlookDay[];
  regional_summaries: boolean;
  class_names: string[];
  attribution: OutlookAttribution;
}
export interface OutlookSummary {
  model_run_at: string;
  days: { valid_at: string; mean_fwi: number | null; covered_share: number; class_shares: number[] | null }[];
}

const ist = "Asia/Kolkata";
const localDay = new Intl.DateTimeFormat("en-IN", { timeZone: ist, dateStyle: "short" });
const label = new Intl.DateTimeFormat("en-IN", { timeZone: ist, dateStyle: "medium" });
const runLabel = new Intl.DateTimeFormat("en-IN", { timeZone: ist, dateStyle: "medium", timeStyle: "short" });
export const outlookDate = (stamp: string) => label.format(new Date(stamp));

export function forecastDays(index: AvailableOutlook, now = Date.now()) {
  if (now >= Date.parse(index.expires_at)) return [];
  return index.days.filter(day => Date.parse(day.valid_at) > now || localDay.format(new Date(day.valid_at)) === localDay.format(now));
}

export function outlookExpiry(index: AvailableOutlook, now = Date.now()) {
  const nextIstMidnight = (Math.floor((now + 19_800_000) / 86_400_000) + 1) * 86_400_000 - 19_800_000;
  return Math.max(0, Math.min(Date.parse(index.expires_at), nextIstMidnight) - now);
}

export function outlookRun(index: AvailableOutlook) {
  return `Model run ${runLabel.format(new Date(index.model_run_at))} IST · ${index.grid_degrees}° model grid`;
}
