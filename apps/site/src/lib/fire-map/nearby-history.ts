import { istDate } from "../timestamps.ts";
import { pastSeasons, seasonMonths } from "./archive-seasons.ts";
import { boxNames, isMonth, openMonths } from "./months.ts";
import type { PublishedVersion } from "./publication.ts";
import { kmBetween } from "../../look/map/dots.ts";

export type NearbyPoint = [longitude: number, latitude: number];
export const nearbyRadius = 5;
const kmPerDegree = 111.2, hour = 3_600_000;

export const roundedPoint = ([lon, lat]: NearbyPoint): NearbyPoint => [Number(lon.toFixed(2)), Number(lat.toFixed(2))];
export const pointAddress = ([lon, lat]: NearbyPoint) => `${lat.toFixed(2)},${lon.toFixed(2)}`;

export function nearbyPoint(value: string | null): NearbyPoint | undefined {
  if (!value || !/^-?\d{1,2}(?:\.\d{1,2})?,-?\d{1,3}(?:\.\d{1,2})?$/.test(value)) return;
  const [lat, lon] = value.split(",").map(Number);
  if (lat >= 0 && lat <= 40 && lon >= 60 && lon <= 100) return roundedPoint([lon, lat]);
}

export function nearbyBounds([lon, lat]: NearbyPoint): [number, number, number, number] {
  const dy = nearbyRadius / kmPerDegree;
  const dx = dy / Math.cos((Math.abs(lat) + dy) * Math.PI / 180);
  return [lon - dx, lat - dy, lon + dx, lat + dy];
}

interface HistoryIndex { schema_version: number; months: string[]; tiles: Record<string, string> }
interface HistoryTile {
  schema_version: number; west: number; south: number; columns: number; rows: number; months: string[]; cells: number[][];
}

/** Sparse rows store month/count pairs for each cell, numbered east first. */
export function addHistory(counts: Map<string, number>, tile: HistoryTile, key: string, at: NearbyPoint) {
  const { west, south, columns, rows, months, cells } = tile;
  if (tile.schema_version !== 1 || `${west}_${south}` !== key ||
      ![columns, rows].every(size => Number.isInteger(size) && size > 0 && size <= 1000) ||
      !Array.isArray(months) || !months.every(isMonth) || !Array.isArray(cells)) throw new Error("Invalid history square");
  for (const [cell, ...values] of cells) {
    if (!Number.isInteger(cell) || cell < 0 || cell >= columns * rows || values.length % 2) throw new Error("Invalid history cell");
    const middle: NearbyPoint = [west + (cell % columns + .5) / columns, south + (Math.floor(cell / columns) + .5) / rows];
    if (kmBetween(at, middle) > nearbyRadius) continue;
    for (let i = 0; i < values.length; i += 2) {
      const month = months[values[i]], count = values[i + 1];
      if (!month || !Number.isSafeInteger(count) || count < 0) throw new Error("Invalid history count");
      if (counts.has(month)) counts.set(month, counts.get(month)! + count);
    }
  }
}

const opened = new WeakMap<PublishedVersion, ReturnType<typeof openHistory>>();
async function openHistory(version: PublishedVersion) {
  const index = await version.object<HistoryIndex>(version.snapshot.seen_before!, "index.json").read();
  if (index.schema_version !== 1 || !Array.isArray(index.months) || !index.months.every(isMonth) ||
      !index.tiles || typeof index.tiles !== "object" || Array.isArray(index.tiles)) throw new Error("Invalid history index");
  const tiles = new Map<string, Promise<HistoryTile>>();
  return {
    index,
    tile(key: string) {
      const old = tiles.get(key);
      if (old) return old;
      const next = version.object<HistoryTile>(index.tiles[key], `${key}.json`).read().catch(error => {
        tiles.delete(key);
        throw error;
      });
      tiles.set(key, next);
      if (tiles.size > 12) tiles.delete(tiles.keys().next().value!);
      return next;
    },
  };
}

export async function nearbyDay(version: PublishedVersion, at: NearbyPoint) {
  return (await version.dayPoints("points")).filter(({ geometry: { coordinates: [lon, lat] } }) => kmBetween(at, [lon, lat]) <= nearbyRadius);
}

export async function nearbyHistory(version: PublishedVersion, at: NearbyPoint, fire?: string) {
  if (!version.snapshot.seen_before) throw new Error("History unavailable");
  let reading = opened.get(version);
  if (!reading) {
    reading = openHistory(version).catch(error => { opened.delete(version); throw error; });
    opened.set(version, reading);
  }
  const { index, tile } = await reading;
  const cutoff = Date.parse(version.snapshot.map_as_of), running = istDate(cutoff).slice(0, 7);
  const currentYear = Number(running.slice(0, 4)) - Number(running.slice(5) < "11");
  const counts = new Map(index.months.filter(key => key < running).map(key => [key, 0]));
  const names = boxNames(nearbyBounds(at));
  await Promise.all(names.filter(key => Object.hasOwn(index.tiles, key)).map(async key => addHistory(counts, await tile(key), key, at)));

  let includesFire = false;
  if (seasonMonths(currentYear).includes(running)) {
    const months = await openMonths(version);
    const row = months?.rows.find(item => item.month === running && item.until);
    const starts = Date.parse(`${running}-01T00:00:00+05:30`);
    if (row || cutoff - starts <= 24 * hour) {
      const through = row ? Date.parse(row.until!) : starts - 1;
      const joinDay = !row || through >= cutoff - 24 * hour;
      const [boxes, recent, groups] = await Promise.all([
        row && months ? Promise.all(names.map(key => months.box(running, key))) : [],
        joinDay && through < cutoff || fire ? nearbyDay(version, at) : [],
        fire ? version.fireGroups("groups").catch(() => []) : [],
      ]);
      const members = new Set(fire ? groups.find(group => group.event === fire)?.members : undefined);
      const firePoints = recent.filter(({ properties }) => members.has(properties.hotspot_id));
      let count = 0;
      for (const box of boxes) {
        if (!box) continue;
        for (let i = 0; i < box.lon.length; i++) {
          const point: NearbyPoint = [box.lon[i], box.lat[i]];
          if (kmBetween(at, point) > nearbyRadius) continue;
          count++;
          if (!includesFire && firePoints.some(({ properties, geometry: { coordinates: [lon, lat] } }) =>
            properties.satellite === box.satellite[i] && Math.floor(Date.parse(properties.observed_at) / 60_000) === box.time[i] / 60_000 &&
            kmBetween(point, [lon, lat]) < .02)) includesFire = true;
        }
      }
      for (const { properties: { observed_at, hotspot_id } } of recent) {
        const time = Date.parse(observed_at);
        if (!joinDay || time < starts || time <= through || time > cutoff) continue;
        count++;
        if (members.has(hotspot_id)) includesFire = true;
      }
      counts.set(running, count);
    }
  }
  const covered = [...counts.keys()];
  const past = pastSeasons(covered.map(month => ({ month, until: null })), currentYear);
  const current = seasonMonths(currentYear).filter(key => key <= running);
  const complete = Array.from({ length: currentYear - 2022 }, (_, i) => seasonMonths(2023 + i)).flat()
    .filter(key => key >= "2024-02" && key <= running).every(key => counts.has(key));
  return { counts, past, current, currentYear, includesFire, complete };
}
