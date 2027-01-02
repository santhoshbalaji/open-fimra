import { language, translate } from './language';
import type { RequestParameters } from 'maplibre-gl';
import symbols from '../../../services/geo-worker/situation-report-symbols.json';
import { isApiRequest } from './config';

import type { ForestClass } from './detection-classes';
export { classes, type ForestClass } from './detection-classes';
/** The public site's age groups. The server's first two bands both fall in the last 24 hours. */
export const ageGroups = [
  { band: 0, label: 'Last 24 hours', short: '24h' },
  { band: 2, label: '1 to 3 days', short: '1–3d' },
  { band: 3, label: '3 to 7 days', short: '3–7d' }
] as const;

/** The age groups a period can hold; after a week the last group has no end. */
export function ageKey(hours: number) {
  return ageGroups.filter(group => group.band === 0 || hours > (group.band === 2 ? 24 : 72))
    .map(group => group.band === 3 && hours > 168 ? { ...group, label: '3 days or more', short: '3d+' } : group);
}
export const triageReasons: Record<string, string> = {
  no_unit: 'No mapped unit covers this point.',
  overlapping_units: 'More than one mapped unit covers this point.',
  dispatch_rule_conflict: 'More than one dispatch rule has the same priority.',
  dispatch_unit_unavailable: 'The rule’s lead unit does not cover this location.',
  shared_boundary: 'This point lies on a shared unit boundary.',
  shared_district: 'More than one unit covers this district. Choose the unit.'
};
export interface Detection {
  id: string | number;
  forest_class: ForestClass;
  observed_at: number;
  longitude?: number;
  latitude?: number;
  beat_code?: string;
  beat_name?: string;
  range_name?: string;
  division_name?: string;
  source?: string;
  product?: string;
  frp_mw?: number;
  confidence?: string | number;
  triage?: string;
  place_hierarchy?: string;
  /** Unit names by level slug. Map tiles send this as JSON text. */
  places?: Places | string;
}

export type Places = Record<string, { code?: string; name?: string } | undefined>;
export interface PlaceLevel { hierarchy: string; depth: number; slug: string; optional?: boolean; labels: Record<string, string> }
export interface Place { label: string; name: string; code: string }

const fallbackLevels = {
  beat: 'Beat', section: 'Section', range: 'Range', sub_division: 'Sub-division', division: 'Division', circle: 'Circle'
};

/**
 * The places a detection falls in, from the smallest unit to the largest below the workspace itself,
 * labelled with the workspace's own level names.
 */
export function placesOf(detection: Pick<Detection, 'places' | 'place_hierarchy'>, levels: readonly PlaceLevel[]): Place[] {
  let places: Places = {};
  if (typeof detection.places === 'string') {
    try { places = detection.places ? JSON.parse(detection.places) as Places : {}; } catch { places = {}; }
  } else if (detection.places) places = detection.places;
  const own = levels.filter(level => level.hierarchy === detection.place_hierarchy && level.depth > 0 && !/^(?:civil[_-])?villages?$/i.test(level.slug) && (!level.optional || places[level.slug]));
  const code = language();
  const base = code.split('-')[0];
  const rows = own.length
    ? [...own].sort((a, b) => b.depth - a.depth).map(level => ({ slug: level.slug, label: (level.labels[code] || level.labels[base] || level.labels.en) || translate(level.slug) }))
    : Object.entries(fallbackLevels).filter(([slug]) => places[slug]).map(([slug, label]) => ({ slug, label: translate(label) }));
  return rows.map(({ slug, label }) => ({ label, name: places[slug]?.name ?? '', code: places[slug]?.code ?? '' }));
}

const sourceNames: Record<string, string> = {
  firms: 'NASA FIRMS', cdse: 'Copernicus Sentinel-3', lsasaf: 'EUMETSAT LSA SAF', manual: 'Manual fire report', fsi: 'Forest Survey of India', demo_fsi: 'Demo data'
};

/** A readable name for a detection source code. */
export function sourceLabel(value: string | null | undefined): string {
  return value ? translate(sourceNames[value] ?? value) : translate('Unknown');
}

export function mapRequest(url: string, base: string, page: string, token: () => string | undefined): RequestParameters {
  if (!isApiRequest(url, base, page)) return { url };
  const bearer = token();
  return bearer ? { url, headers: { Authorization: 'Bearer ' + bearer } } : { url };
}

export const incidentOffset = symbols.incident.offset as [number, number];

