import { crc32, deflateSync } from "node:zlib";

/** Synthetic past months in the format of publication_months.py. */
const world = 512 * 2 ** 5;
const across = lon => (lon + 180) / 360 * world;
const down = lat => (1 - Math.asinh(Math.tan(lat * Math.PI / 180)) / Math.PI) / 2 * world;
const left = Math.floor(across(67)), top = Math.floor(down(38));
const frame = { zoom: 5, left, top, width: Math.ceil(across(98.5)) - left, height: Math.ceil(down(6)) - top };
const day = 86_400_000, india = 19_800_000;

/** A picture with one white pixel for each place. */
export function dotPicture(points, background = 0) {
  const line = frame.width + 1, rows = Buffer.alloc(line * frame.height);
  if (background) for (let i = 0; i < rows.length; i += line) rows.fill(background, i + 1, i + line);
  for (const { lon, lat } of points) rows[(Math.floor(down(lat)) - top) * line + 1 + Math.floor(across(lon)) - left] = 255;
  const chunk = (kind, data) => {
    const body = Buffer.concat([Buffer.from(kind), data]), size = Buffer.alloc(4), sum = Buffer.alloc(4);
    size.writeUInt32BE(data.length);
    sum.writeUInt32BE(crc32(body));
    return Buffer.concat([size, body, sum]);
  };
  const head = Buffer.alloc(13);
  head.writeUInt32BE(frame.width, 0);
  head.writeUInt32BE(frame.height, 4);
  head[8] = 8;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", head), chunk("IDAT", deflateSync(rows)), chunk("IEND", Buffer.alloc(0))]);
}

const id = (year, i) => `IN-${year}-${"B".repeat(24)}${"ABCDEFGHIJKLMNOPQRSTUVWXYZ"[Math.floor(i / 26)]}${"ABCDEFGHIJKLMNOPQRSTUVWXYZ"[i % 26]}`;
const at = (date, time) => new Date(`${date}T${time}:00+05:30`).toISOString();
const spot = (date, time, lon, lat, district, satellite = "N20") => ({ date, seen: at(date, time), lon, lat, district, satellite });
const heat = (district, lon, lat, days, satellite) => days.map((n, i) =>
  spot(`2026-03-${String(n).padStart(2, "0")}`, `${13 + i % 2}:0${i % 10}`, lon + i * .004, lat + i * .003, district, satellite));
const fire = (year, i, district, first, last, hotspots, lon, lat) => ({ id: id(year, i), district, first, last, hotspots, lon, lat });

export const fixtureMonths = {
  "2026-04": { until: "2026-04-14T10:00:00Z", days: 14, other: 3,
    points: [spot("2026-04-02", "13:10", 78.4, 22.45, "9999"), spot("2026-04-14", "02:05", 78.41, 22.46, "9999")],
    fires: [fire(2026, 50, "9999", at("2026-03-30", "13:00"), at("2026-04-02", "13:10"), 9, 78.4, 22.45)] },
  "2026-03": { days: 31, other: 12,
    points: [...heat("9999", 78.38, 22.44, Array.from({ length: 30 }, (_, i) => 1 + i)), ...heat("10000", 78, 22.15, [5, 5, 6, 6, 6, 6, 7, 31], "N21"),
      spot("2026-03-31", "23:59", 78.9, 21.4, null), spot("2026-03-01", "00:00", 78.9, 21.4, null)],
    // Eight of these fires have one place, so their marks lie on top of each other.
    fires: [...Array.from({ length: 8 }, (_, i) => fire(2026, i, "9999", at("2026-02-27", "13:00"), at(`2026-03-${10 + i}`, "13:05"), 8 + i, 78.4, 22.455)),
      fire(2026, 8, "9999", at("2026-03-20", "13:00"), at("2026-03-31", "23:50"), 21, 78.47, 22.5),
      fire(2026, 9, "10000", at("2026-03-05", "13:00"), at("2026-03-07", "13:00"), 8, 78, 22.15),
      fire(2026, 10, undefined, at("2026-03-29", "13:00"), at("2026-03-31", "23:59"), 8, 78.9, 21.4)] },
  "2025-11": { days: 30, other: 0, points: [spot("2025-11-01", "00:00", 78.41, 22.45, "9999")], fires: [] },
  "2024-02": { days: 29, other: 0, points: [], fires: [] },
};

const places = [["9999", "Demo District", "demo-district-9999"], ["10000", "Second District", "second-district-10000"]]
  .map(([lgd_code, name, slug], i) => ({ name, lgd_code, slug, url: `/places/demo-state-999/${slug}`, state_lgd_code: "999", state_name: "Demo State",
    map_bounds: i ? [77.8, 22, 78.2, 22.3] : [78.3, 22.36, 78.52, 22.54] }));

/** Write the files of each month, and give back the path of their list. */
export async function monthFixture(root, writeObject) {
  const put = async (name, value) => (await writeObject(root, name, Buffer.isBuffer(value) ? value : JSON.stringify(value))).path;
  const months = [];
  for (const [month, { until = null, days, other, points, fires }] of Object.entries(fixtureMonths)) {
    const first = Date.parse(`${month}-01`), startsAt = first - india;
    const dates = Array.from({ length: days }, (_, i) => new Date(first + i * day).toISOString().slice(0, 10));
    const series = own => dates.map(date => own.filter(point => point.date === date).length);
    const boxes = {};
    for (const [name, own] of Map.groupBy(points, ({ lon, lat }) => `${Math.floor(lon)}_${Math.floor(lat)}`)) {
      const [west, south] = name.split("_").map(Number), satellites = [...new Set(own.map(point => point.satellite))].sort();
      const minutes = own.map(point => (Date.parse(point.seen) - startsAt) / 60_000);
      const order = own.map((_, i) => i).sort((a, b) => minutes[a] - minutes[b]);
      boxes[name] = await put("points.json", { west, south, steps: 10_000, x: order.map(i => Math.round((own[i].lon - west) * 10_000)),
        y: order.map(i => Math.round((own[i].lat - south) * 10_000)), minutes: order.map((i, n) => minutes[i] - (n ? minutes[order[n - 1]] : 0)),
        satellites, satellite: order.map(i => satellites.indexOf(own[i].satellite)) });
    }
    const rows = [...fires].sort((a, b) => b.last.localeCompare(a.last) || a.id.localeCompare(b.id))
      .map(({ id, district, first, last, hotspots, lon, lat }) => [id, district ? "999" : null, district ?? null, first, last, hotspots, lon, lat]);
    const inDistrict = code => points.filter(point => point.district === code), named = points.filter(point => point.district);
    const large = code => rows.filter(row => row[2] === code).length;
    const head = { schema_version: 1, month, until };
    const files = {};
    if (named.length || fires.length) files[999] = await put("state.json", { ...head, state: "999", days: series(named),
      districts: places.filter(place => inDistrict(place.lgd_code).length).map(({ lgd_code: code }) =>
        [code, inDistrict(code).length, 0, large(code), series(inDistrict(code))]), fires: rows.filter(row => row[1]) });
    if (rows.some(row => !row[1])) files.none = await put("state.json", { ...head, state: null, fires: rows.filter(row => !row[1]) });
    const counts = Buffer.from("day_in_india,state_lgd_code,state,district_lgd_code,district,hotspots_in_forest_or_tree_cover,hotspots_on_other_land\n");
    const summary = await put("month.json", { ...head, first_day: dates[0], last_day: dates.at(-1), starts_at: new Date(startsAt).toISOString(),
      hotspots: points.length, other_land: other, large_fires: rows.length, days: series(points),
      large_days: dates.map(date => rows.filter(row => new Date(Date.parse(row[4]) + india).toISOString().startsWith(date)).length),
      states: [["999", named.length, other, rows.filter(row => row[1]).length], ["98", 0, 0, 0]],
      no_state: [points.length - named.length, 0, rows.filter(row => !row[1]).length],
      top_districts: places.map(place => [place, inDistrict(place.lgd_code).length, large(place.lgd_code)]).filter(row => row[1]).sort((a, b) => b[1] - a[1]),
      dots: { ...frame, count: points.length, file: await put("dots.png", dotPicture(points)) },
      boxes: await put("boxes.json", boxes), state_files: files,
      counts_file: { path: await put(`hotspot-counts-${month}.csv`, counts), bytes: counts.length } });
    months.push({ month, file: summary, hotspots: points.length, other_land: other, large_fires: rows.length, until });
  }
  return put("index.json", { schema_version: 1, months: months.reverse(), download_days: { "2026-04": "2026-04-13" } });
}
