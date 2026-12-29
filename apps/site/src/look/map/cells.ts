import { cellToBoundary, cellToLatLng } from "h3-js";
import type { Position } from "geojson";
import type { AreaCells } from "../../lib/fire-map/publication";

/** An area with hotspots on other land. Its colour is the age of the newest one. */
export interface Cell { ring: Position[]; middle: [lat: number, lon: number]; count: number; age: 0 | 1 | 2 }

const ages: Record<string, Cell["age"]> = { lt_6h: 0, "6h_24h": 0, "1d_3d": 1, "3d_7d": 2 };

/** Join the satellites and the ages of each area. A day leaves out everything older. */
export function otherLand(file: AreaCells, day: boolean): Cell[] {
  const [cell, land, , age, count] = ["h3_cell", "tree_cover_class", "source", "age", "count"].map(name => {
    const at = file.columns.indexOf(name);
    if (at < 0) throw new Error("Unsupported area cells");
    return at;
  });
  const found = new Map<string, { count: number; age: Cell["age"] }>();
  for (const row of file.rows) {
    if (row[land] !== "outside_tree_cover") continue;
    const seen = ages[row[age]];
    if (seen === undefined) throw new Error("Unsupported age of an area cell");
    if (day && seen) continue;
    const before = found.get(String(row[cell]));
    found.set(String(row[cell]), { count: (before?.count ?? 0) + Number(row[count]), age: before && before.age < seen ? before.age : seen });
  }
  return [...found].map(([id, facts]) => ({ ring: cellToBoundary(id, true), middle: cellToLatLng(id), ...facts }));
}
