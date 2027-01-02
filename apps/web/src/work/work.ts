import { translate } from '../language';
import { workspaceFormat } from '../workspace-format';

/** The map panel's work lists. The server sorts each open case into one (see alert_work_bucket). */
export const workBuckets = ['due_now', 'needs_unit', 'waiting_report', 'waiting_review'] as const;
export type WorkBucket = typeof workBuckets[number];
export const bucketWords: Record<WorkBucket, { title: string; hint: string }> = {
  due_now: { title: 'Due now', hint: 'due within 2 hours' },
  needs_unit: { title: 'Needs a unit', hint: 'No unit chosen yet' },
  waiting_report: { title: 'Waiting for a report', hint: 'Team sent or on site' },
  waiting_review: { title: 'Waiting for review', hint: 'First or final report' }
};
export const isBucket = (value: string | null): value is WorkBucket => workBuckets.includes(value as WorkBucket);

export interface WorkUnit { path: string; name: string; level: string; open: number; late: number; large: number; hotspots: number }
export interface WorkCase {
  id: string; longitude: number | null; latitude: number | null; observedAt: string; dueAt: string | null;
  late: boolean; bucket: WorkBucket | null; large: boolean;
}
export interface WorkPanel {
  unit: { path: string; name: string; level: string; bounds: [number, number, number, number] | null } | null;
  trail: { path: string; name: string }[];
  hotspots: number; steady: number; lastSeen: string | null; largeFires: number;
  open: number; late: number;
  buckets: Record<WorkBucket | 'due_now_late', number>;
  units: WorkUnit[];
  cases: WorkCase[];
  since: string | null;
  newCasesTo: 'range' | 'division';
  outsidePictures: boolean;
}

/** The time tabs: as on the public map, plus a past season or month the server holds. */
export type WindowKey = '24h' | '7d' | 'season' | `season:${number}` | `month:${string}`;
const ist = 5.5 * 3600_000;

export function readWindow(value: string | null): WindowKey {
  return value && /^(?:24h|7d|season|season:\d{4}|month:\d{4}-(?:0[1-9]|1[0-2]))$/.test(value) ? value as WindowKey : '24h';
}

/** A season runs from 1 November to 30 June in India Standard Time, named by its first year. */
export function seasonOf(at: Date): number {
  const local = new Date(at.getTime() + ist);
  return local.getUTCMonth() >= 10 ? local.getUTCFullYear() : local.getUTCFullYear() - 1;
}
const istMidnight = (year: number, month: number) => new Date(Date.UTC(year, month, 1) - ist);

/** The start and end of a window. An end in the future means now. */
export function windowBounds(key: WindowKey, now: Date): { from: Date; to: Date } {
  if (key === '24h') return { from: new Date(now.getTime() - 24 * 3600_000), to: now };
  if (key === '7d') return { from: new Date(now.getTime() - 7 * 24 * 3600_000), to: now };
  if (key.startsWith('month:')) {
    const [year, month] = key.slice(6).split('-').map(Number);
    const to = istMidnight(year, month);
    return { from: istMidnight(year, month - 1), to: to < now ? to : now };
  }
  const season = key === 'season' ? seasonOf(now) : Number(key.slice(7));
  const to = istMidnight(season + 1, 6);
  return { from: istMidnight(season, 10), to: to < now ? to : now };
}

/** Past seasons and months with data on the server, newest first. */
export function pastPeriods(since: string | null, now: Date) {
  if (!since) return { seasons: [] as number[], months: [] as string[] };
  const first = new Date(since);
  const seasons: number[] = [];
  for (let season = seasonOf(now) - 1; season >= seasonOf(first); season--) seasons.push(season);
  const months: string[] = [];
  const local = new Date(now.getTime() + ist);
  const start = new Date(first.getTime() + ist);
  for (let year = local.getUTCFullYear(), month = local.getUTCMonth();
    year > start.getUTCFullYear() || (year === start.getUTCFullYear() && month >= start.getUTCMonth());
    month === 0 ? (year--, month = 11) : month--) {
    months.push(`${year}-${String(month + 1).padStart(2, '0')}`);
  }
  return { seasons, months };
}

export const seasonName = (season: number) => `${season}–${String(season + 1).slice(2)}`;
export function monthName(key: string): string {
  const [year, month] = key.split('-').map(Number);
  return new Intl.DateTimeFormat('en-IN', { month: 'long', year: 'numeric', timeZone: 'UTC' }).format(new Date(Date.UTC(year, month - 1)));
}

/** A time of day in India, as the design shows it: 14:06 IST. */
export function clock(value: string | Date): string {
  return new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone: 'Asia/Kolkata' })
    .format(new Date(value)) + ' IST';
}

function span(minutes: number): string {
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  if (!hours) return translate('{0} min', [rest]);
  return rest ? translate('{0} hr {1} min', [hours, rest]) : translate('{0} hr', [hours]);
}

/** When a case is due, always shown: "Late by 24 min" or "Due in 1 hr 12 min", and the clock time. */
export function dueWords(dueAt: string | null | undefined, now: number) {
  if (!dueAt) return null;
  const minutes = Math.round((Date.parse(dueAt) - now) / 60_000);
  const late = minutes < 0;
  return {
    late,
    words: late ? translate('Late by {0}', [span(-minutes)]) : minutes ? translate('Due in {0}', [span(minutes)]) : translate('Due now'),
    at: translate('Due {0}', [clock(dueAt)])
  };
}

/** The words on a case's one main button, by the step it moves to. */
const actions: Record<string, string> = {
  acknowledged: 'Accept the case', assigned: 'Choose a lead', team_sent: 'Record team sent', reached_site: 'Record arrival',
  flash_update: 'Send a first update', response_update: 'Send an update', controlled: 'Record under control',
  extinguished: 'Record fire out', watch: 'Start the watch', first_report: 'Write the first report',
  final_report: 'Write the final report', verified: 'Record the review', closed: 'Close the case', reopened: 'Reopen the case'
};
export function actionWords(step: string | null | undefined, label = ''): string {
  return translate(step && actions[step] || label || 'No next step');
}

export interface CaseMessage {
  id: string; place: string; observedAt: string | number; latitude?: number | null; longitude?: number | null; next: string;
}
/** A short plain message for the groups staff already use. */
export function caseMessage(item: CaseMessage, link: string): string {
  const seen = typeof item.observedAt === 'number' ? new Date(item.observedAt * 1000) : new Date(item.observedAt);
  const lines = [
    translate('Possible fire, not confirmed. Case {0}.', [item.id]),
    translate('Place: {0}', [item.place]),
    translate('Seen by satellite: {0}', [workspaceFormat.dateTime(seen)])
  ];
  if (item.latitude != null && item.longitude != null) {
    const at = `${item.latitude.toFixed(5)},${item.longitude.toFixed(5)}`;
    lines.push(translate('Position: {0}', [`https://www.openstreetmap.org/?mlat=${item.latitude.toFixed(5)}&mlon=${item.longitude.toFixed(5)}#map=14/${at.replace(',', '/')}`]));
  }
  lines.push(translate('Next step: {0}', [item.next]), link);
  return lines.join('\n');
}

/** A satellite pixel's size in metres across and along the satellite's path. */
export interface PixelSize { longitude: number; latitude: number; scan: number; track: number }

/** The ground a pixel covers, as a closed ring of longitude and latitude. */
export function pixelOutline({ longitude: x, latitude: y, scan, track }: PixelSize): [number, number][] {
  const dx = scan / 2 / (111_320 * Math.cos(y * Math.PI / 180));
  const dy = track / 2 / 110_574;
  return [[x - dx, y - dy], [x + dx, y - dy], [x + dx, y + dy], [x - dx, y + dy], [x - dx, y - dy]];
}
