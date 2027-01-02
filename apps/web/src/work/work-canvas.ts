import { GeoJSONSource, Map as LibreMap, setWorkerUrl, type ExpressionSpecification, type LayerSpecification, type MapGeoJSONFeature, type RequestParameters } from 'maplibre-gl';
import type { Feature, FeatureCollection, Point, Polygon } from 'geojson';
import type { WorkspaceMap } from '../map-style';

/** The public map's colours, read from the page so light and dark follow the theme. */
export const look = (name: string) => getComputedStyle(document.documentElement).getPropertyValue('--look-' + name).trim();

export interface Dot {
  id: string; observedAt: number; age: number; forestClass: string; alertId: string; large: boolean;
  beat: string; range: string; satellite: string; longitude: number; latitude: number;
}
export interface MapCase { id: string; longitude: number; latitude: number; age: number; large: boolean; shown: boolean }
export interface Pixel { longitude: number; latitude: number; scan: number; track: number; chosen: boolean }
export interface LayerChoice { id: string; label: string; layers: string[] }

const empty: FeatureCollection = { type: 'FeatureCollection', features: [] };
const point = (coordinates: [number, number], properties = {}): Feature<Point> =>
  ({ type: 'Feature', properties, geometry: { type: 'Point', coordinates } });
const ages = (): ExpressionSpecification => ['match', ['get', 'age'], 0, look('fire'), 1, look('fire-days'), look('fire-week')];
const steady: ExpressionSpecification = ['==', ['get', 'forest_class'], 'fixed_heat_source'];
const dotSize: ExpressionSpecification = ['interpolate', ['linear'], ['zoom'], 3, 2.6, 5, 3.6, 9, 6];

/** Reference layers: land, tree cover, known heat sources and the department's own borders and names. */
function referenceLayers(info: WorkspaceMap): { layers: LayerSpecification[]; choices: LayerChoice[] } {
  const units = { source: 'reference', 'source-layer': 'units' } as const;
  const layers: LayerSpecification[] = [
    { id: 'land', type: 'fill', ...units, filter: ['==', ['get', 'depth'], 0], paint: { 'fill-color': look('map-india') } },
    { id: 'forest', type: 'fill', source: 'reference', 'source-layer': 'forest', paint: { 'fill-color': look('map-tree'), 'fill-opacity': 0.42 } },
    { id: 'exclusions', type: 'fill', source: 'reference', 'source-layer': 'exclusions', paint: { 'fill-color': look('map-land'), 'fill-opacity': 0.85 } }
  ];
  const choices: LayerChoice[] = [
    { id: 'forest', label: 'Tree cover', layers: ['forest'] },
    { id: 'exclusions', label: 'Known heat source areas', layers: ['exclusions'] }
  ];
  const levels = [...info.levels].sort((a, b) => b.depth - a.depth);
  for (const level of levels) {
    const { hierarchy, depth } = level;
    const id = `line-${hierarchy}-${depth}`;
    // A border never fades out as the map zooms in; deeper ones join as it does.
    const minzoom = depth < 3 ? 0 : Math.min(11, 2 + depth * 2);
    layers.push({ id, type: 'line', ...units, minzoom, filter: ['all', ['==', ['get', 'hierarchy'], hierarchy], ['==', ['get', 'depth'], depth]],
      paint: { 'line-color': look('map-line'), 'line-width': Math.max(0.6, 2.2 - depth * 0.4), 'line-opacity': depth > 2 ? 0.55 : 1 } });
    if (depth > 0) choices.push({ id, label: (level.labels.en || level.slug) + ' borders', layers: [id] });
  }
  for (const level of levels.filter(item => item.depth > 0 && !/^(?:civil[_-])?villages?$/i.test(item.slug))) {
    const id = `name-${level.hierarchy}-${level.depth}`;
    layers.push({ id, type: 'symbol', source: 'reference', 'source-layer': 'unit_labels', minzoom: Math.min(12, 4 + level.depth * 1.5),
      filter: ['all', ['==', ['get', 'hierarchy'], level.hierarchy], ['==', ['get', 'depth'], level.depth]],
      layout: { 'text-field': ['get', 'name'], 'text-font': ['sans-serif'], 'text-size': 12 },
      paint: { 'text-color': look('map-line'), 'text-halo-color': look('map-edge'), 'text-halo-width': 1.5 } });
  }
  choices.push({ id: 'names', label: 'Place names', layers: layers.filter(layer => layer.id.startsWith('name-')).map(layer => layer.id) });
  return { layers, choices };
}

/** The department's map: the same look and marks as the public map, with the department's own work. */
export class WorkCanvas {
  readonly map: LibreMap;
  private referenceIds: string[] = [];
  private tiles = '';
  choices: LayerChoice[] = [];
  /** The layer pictures from outside lie below, so borders and marks stay on top. */
  firstLine = 'dots';

  constructor(container: HTMLElement, request: (url: string) => RequestParameters, private readonly events: {
    ready: () => void; pick: (dot: Dot | null) => void; idle: (dots: Dot[]) => void; failed: (source: string, status?: number) => void;
  }) {
    setWorkerUrl(new URL('map/maplibre-gl-worker.mjs', document.baseURI).href);
    this.map = new LibreMap({
      container, transformRequest: request, attributionControl: false, renderWorldCopies: false, dragRotate: false,
      pitchWithRotate: false, canvasContextAttributes: { antialias: true },
      style: { version: 8, sources: {}, layers: [{ id: 'sea', type: 'background', paint: { 'background-color': look('map-sea') } }] }
    });
    const map = this.map;
    map.touchZoomRotate.disableRotation();
    map.on('error', event => {
      const source = 'sourceId' in event ? String(event.sourceId) : '';
      const status = (event.error as { status?: number }).status ?? (Number(/\((\d{3})\)/.exec(event.error.message)?.[1]) || undefined);
      events.failed(source, status);
    });
    map.once('load', () => {
      for (const id of ['cases', 'pixels', 'chosen', 'here']) map.addSource(id, { type: 'geojson', data: empty });
      map.addLayer({ id: 'pixels', type: 'fill', source: 'pixels', paint: { 'fill-color': look('fire'), 'fill-opacity': ['case', ['get', 'chosen'], 0.45, 0.12] } });
      map.addLayer({ id: 'pixel-lines', type: 'line', source: 'pixels',
        paint: { 'line-color': ['case', ['get', 'chosen'], look('map-line'), look('fire')], 'line-width': ['case', ['get', 'chosen'], 1.5, 0.8] } });
      map.addLayer({ id: 'case-dots', type: 'circle', source: 'cases', filter: ['get', 'shown'], layout: { visibility: 'none' },
        paint: { 'circle-radius': dotSize, 'circle-color': ages(), 'circle-stroke-color': look('map-edge'), 'circle-stroke-width': 0.8 } });
      map.addLayer({ id: 'large', type: 'circle', source: 'cases', filter: ['get', 'large'],
        paint: { 'circle-radius': ['interpolate', ['linear'], ['zoom'], 3, 7, 9, 12], 'circle-opacity': 0, 'circle-stroke-width': 2,
          'circle-stroke-color': look('map-line') } });
      map.addLayer({ id: 'chosen', type: 'circle', source: 'chosen',
        paint: { 'circle-radius': 11, 'circle-opacity': 0, 'circle-stroke-width': 3, 'circle-stroke-color': look('map-line') } });
      map.addLayer({ id: 'here', type: 'circle', source: 'here',
        paint: { 'circle-radius': 7, 'circle-stroke-width': 3, 'circle-color': look('here'), 'circle-stroke-color': look('map-edge') } });
      events.ready();
    });
    map.on('click', event => {
      const layers = ['dots', 'case-dots'].filter(id => map.getLayer(id) && map.getLayoutProperty(id, 'visibility') !== 'none');
      const [feature] = layers.length ? map.queryRenderedFeatures(event.point, { layers }) : [];
      events.pick(feature ? readDot(feature) : null);
    });
    for (const layer of ['dots', 'case-dots', 'large']) {
      map.on('mouseenter', layer, () => { map.getCanvas().style.cursor = 'pointer'; });
      map.on('mouseleave', layer, () => { map.getCanvas().style.cursor = ''; });
    }
    map.on('idle', () => {
      if (!map.getLayer('dots')) return;
      const dots = new Map<string, Dot>();
      for (const feature of map.queryRenderedFeatures({ layers: ['dots'] })) {
        const dot = readDot(feature);
        dots.set(dot.id, dot);
      }
      events.idle([...dots.values()].sort((a, b) => b.observedAt - a.observedAt));
    });
  }

  /** Put in the department's land, tree cover and borders. Called again when the layers change. */
  setReference(url: string, info: WorkspaceMap, hidden: ReadonlySet<string>): void {
    const map = this.map;
    for (const id of this.referenceIds) if (map.getLayer(id)) map.removeLayer(id);
    if (map.getSource('reference')) map.removeSource('reference');
    map.addSource('reference', { type: 'vector', tiles: [url] });
    const { layers, choices } = referenceLayers(info);
    this.choices = choices;
    for (const layer of layers) map.addLayer(layer, 'pixels');
    this.referenceIds = layers.map(layer => layer.id);
    this.firstLine = layers.find(layer => layer.type === 'line')?.id ?? 'pixels';
    this.hide(hidden);
  }

  hide(hidden: ReadonlySet<string>): void {
    for (const choice of this.choices) {
      for (const id of choice.layers) if (this.map.getLayer(id)) this.map.setLayoutProperty(id, 'visibility', hidden.has(choice.id) ? 'none' : 'visible');
    }
  }

  /** The hotspot dots, asked for with the same window as the panel numbers. */
  setDots(url: string): void {
    const map = this.map;
    if (url === this.tiles) return;
    this.tiles = url;
    if (map.getLayer('dots')) map.removeLayer('dots');
    if (map.getSource('detections')) map.removeSource('detections');
    if (!url) return;
    map.addSource('detections', { type: 'vector', tiles: [url] });
    map.addLayer({ id: 'dots', type: 'circle', source: 'detections', 'source-layer': 'detections',
      layout: { 'circle-sort-key': ['get', 'observed_at'] },
      paint: { 'circle-radius': ['case', steady, ['*', 1.1, dotSize], dotSize],
        'circle-color': ['case', steady, look('map-edge'), ages()],
        'circle-stroke-color': ['case', steady, look('steady'), look('map-edge')],
        'circle-stroke-width': ['case', steady, 2, 0.8] } }, 'case-dots');
  }

  refreshDots(): void {
    if (this.map.getSource('detections')) this.map.refreshTiles('detections');
  }

  /** Open cases: large ones get the ring, and a work list shows only its own cases. */
  setCases(cases: MapCase[], listOnly: boolean): void {
    this.map.getSource<GeoJSONSource>('cases')?.setData({ type: 'FeatureCollection',
      features: cases.map(item => point([item.longitude, item.latitude], { id: item.id, alert_id: item.id, age: item.age, large: item.large, shown: item.shown })) });
    if (this.map.getLayer('case-dots')) {
      this.map.setLayoutProperty('case-dots', 'visibility', listOnly ? 'visible' : 'none');
      this.map.setLayoutProperty('dots', 'visibility', listOnly ? 'none' : 'visible');
    }
  }

  choose(at: [number, number] | null): void {
    this.map.getSource<GeoJSONSource>('chosen')?.setData({ type: 'FeatureCollection', features: at ? [point(at)] : [] });
  }

  here(at: [number, number] | null): void {
    this.map.getSource<GeoJSONSource>('here')?.setData({ type: 'FeatureCollection', features: at ? [point(at)] : [] });
  }

  /** Satellite pixels as outlines on the ground: they show where heat was seen, not how large a fire is. */
  setPixels(pixels: Pixel[]): void {
    const features = pixels.map((pixel): Feature<Polygon> => {
      const dx = pixel.scan / 2 / (111.32 * Math.cos(pixel.latitude * Math.PI / 180));
      const dy = pixel.track / 2 / 110.57;
      const [x, y] = [pixel.longitude, pixel.latitude];
      return { type: 'Feature', properties: { chosen: pixel.chosen },
        geometry: { type: 'Polygon', coordinates: [[[x - dx, y - dy], [x + dx, y - dy], [x + dx, y + dy], [x - dx, y + dy], [x - dx, y - dy]]] } };
    });
    this.map.getSource<GeoJSONSource>('pixels')?.setData({ type: 'FeatureCollection', features });
  }

  /** Colours follow the theme. */
  recolour(): void {
    const map = this.map;
    if (!map.getLayer('chosen')) return;
    map.setPaintProperty('sea', 'background-color', look('map-sea'));
    map.setPaintProperty('pixels', 'fill-color', look('fire'));
    map.setPaintProperty('pixel-lines', 'line-color', ['case', ['get', 'chosen'], look('map-line'), look('fire')]);
    map.setPaintProperty('case-dots', 'circle-color', ages());
    map.setPaintProperty('case-dots', 'circle-stroke-color', look('map-edge'));
    map.setPaintProperty('large', 'circle-stroke-color', look('map-line'));
    map.setPaintProperty('chosen', 'circle-stroke-color', look('map-line'));
    map.setPaintProperty('here', 'circle-color', look('here'));
    map.setPaintProperty('here', 'circle-stroke-color', look('map-edge'));
    const tiles = this.tiles;
    this.tiles = '';
    this.setDots(tiles);
  }

  remove(): void {
    this.map.remove();
  }
}

function readDot(feature: MapGeoJSONFeature): Dot {
  const p = feature.properties;
  const [longitude, latitude] = feature.geometry.type === 'Point' ? feature.geometry.coordinates : [0, 0];
  return {
    id: String(p['id'] ?? feature.id), observedAt: Number(p['observed_at'] ?? 0), age: Number(p['age'] ?? 0),
    forestClass: String(p['forest_class'] ?? ''), alertId: p['alert_id'] ? String(p['alert_id']) : '', large: p['large'] === true || p['large'] === 'true',
    beat: String(p['beat_name'] ?? ''), range: String(p['range_name'] ?? ''), satellite: String(p['satellite'] ?? p['source'] ?? ''),
    longitude, latitude
  };
}
