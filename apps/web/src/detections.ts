import { workspaceFormat } from './workspace-format';
import { language, translate } from './language';
import type { ExpressionSpecification, MapGeoJSONFeature, RequestParameters, SymbolLayerSpecification } from 'maplibre-gl';
import { markPath, type MarkShape } from '../../../packages/map-symbols/geometry';
import symbols from '../../../services/geo-worker/situation-report-symbols.json';
import { ageColours, mapColours } from './token-values';
import { isApiRequest } from './config';
import type { Theme } from './theme';

import type { ForestClass } from './detection-classes';
export { classes, type ForestClass } from './detection-classes';
export const shortClasses: Record<ForestClass, string> = {
  inside: 'Inside', near_edge: 'Edge', outside: 'Outside', fixed_heat_source: 'Fixed heat'
};
export { ageLabels } from './token-values';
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

const confidenceWords: Record<string, string> = { l: 'Low', low: 'Low', n: 'Nominal', nominal: 'Nominal', h: 'High', high: 'High' };

/** VIIRS sends l, n or h; MODIS sends a percentage. */
export function confidenceLabel(value: string | number | null | undefined): string {
  if (value === null || value === undefined || value === '') return translate('Unknown');
  const text = String(value).trim();
  const word = confidenceWords[text.toLowerCase()];
  if (word) return translate(word);
  return /^\d+(\.\d+)?$/.test(text) ? text + '%' : text;
}

export function readDetection(feature: Pick<MapGeoJSONFeature, 'id' | 'properties'> & Partial<Pick<MapGeoJSONFeature, 'geometry'>>): Detection {
  const coordinates = feature.geometry?.type === 'Point' ? feature.geometry.coordinates : null;
  return { ...feature.properties, ...(coordinates && { longitude: coordinates[0], latitude: coordinates[1] }),
    id: feature.properties['id'] ?? feature.id } as Detection;
}

export function tileErrorStatus(error: { message: string; status?: number }): number | undefined {
  if (error.status !== undefined) return error.status;
  // Worker messages can preserve MapLibre's AJAXError message but drop its custom fields.
  const match = /^AJAXError: .*? \((\d{3})\): /.exec(error.message);
  return match ? Number(match[1]) : undefined;
}

export function tileUrl(base: string, slug: string, hours: number, forestClasses: string, unitPath: string): string {
  const url = base.replace(/\/$/, '') + '/api/v1/workspaces/' + encodeURIComponent(slug) +
    '/tiles/detections/{z}/{x}/{y}.mvt?hours=' + hours;
  return url + '&classes=' + forestClasses + (unitPath ? '&unitPath=' + encodeURIComponent(unitPath) : '');
}

export function mapRequest(url: string, base: string, page: string, token: () => string | undefined): RequestParameters {
  if (!isApiRequest(url, base, page)) return { url };
  const bearer = token();
  return bearer ? { url, headers: { Authorization: 'Bearer ' + bearer } } : { url };
}

export function symbolStyle(cls: ForestClass, age: number, theme: Theme) {
  const { shape, radius, palette } = symbols.forestClasses[cls];
  return { shape, radius, color: palette === 'age' ? ageColours[theme][age] : mapColours[theme].neutralMark };
}

export const incidentOffset = symbols.incident.offset as [number, number];

export function iconName(cls: ForestClass, age: number, theme: Theme): string {
  return ['fire', theme, cls, age].join('-');
}

export function symbolImage(cls: ForestClass | 'incident', age: number, theme: Theme): ImageData {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 40;
  const ctx = canvas.getContext('2d')!;
  ctx.scale(2, 2);
  const { shape, radius, color } = cls === 'incident'
    ? { ...symbols.incident, color: mapColours[theme].selection }
    : symbolStyle(cls, age, theme);
  const path = new Path2D(markPath(shape === 'ring' ? 'circle' : shape as MarkShape, canvas.width / 4, radius));
  ctx.lineJoin = 'round';
  ctx.strokeStyle = mapColours[theme].ageOutline;
  if (shape !== 'ring') {
    ctx.fillStyle = color;
    ctx.fill(path);
    ctx.lineWidth = 2;
    ctx.stroke(path);
  } else {
    ctx.lineWidth = 5;
    ctx.stroke(path);
    ctx.strokeStyle = color;
    ctx.lineWidth = 2.5;
    ctx.stroke(path);
  }
  return ctx.getImageData(0, 0, canvas.width, canvas.height);
}

export function detectionLayer(theme: Theme): SymbolLayerSpecification {
  const image: ExpressionSpecification = ['concat', 'fire-' + theme + '-', ['get', 'forest_class'], '-', ['to-string', ['get', 'age']]];
  return {
    id: 'detections', source: 'detections', 'source-layer': 'detections', type: 'symbol',
    layout: { 'icon-image': image, 'icon-overlap': 'always', 'symbol-z-order': 'source',
      'symbol-sort-key': ['get', 'observed_at'] }
  };
}

/** Observation age to the minute, short enough to fit in the map picker. */
export function detectionAge(seconds: number, now: number): string {
  const minutes = Math.max(0, Math.floor((now / 1000 - seconds) / 60));
  if (!minutes) return translate('Just now');
  if (language() !== 'en') return translate('{0} ago', [workspaceFormat.duration(minutes * 60)]);
  const parts = [
    [Math.floor(minutes / 1440), 'd'],
    [Math.floor(minutes / 60) % 24, 'h'],
    [minutes % 60, 'm']
  ];
  return parts.filter(([value]) => value).map(([value, unit]) => `${value}${unit}`).join(' ') + ' ago';
}

export function relativeAge(seconds: number, now: number): string {
  const minutes = Math.max(0, Math.floor((now / 1000 - seconds) / 60));
  return minutes ? workspaceFormat.age(new Date(seconds * 1000), new Date(now)) : translate('Just now');
}
