import assert from "node:assert/strict";
import test from "node:test";
import { isFull, pictureQuality, pictureSearch, pictureTiles, readPictures, readSharpPictures, sharpDay, sharpSearch, sharpTileUrl, stillFits, viewTiles }
  from "../../../packages/satellite-pictures/satellite.ts";
import { detailedCheck, detailedSource, detailedTiles, readDetailedDate } from "../../../packages/satellite-pictures/detailed.ts";

const entry = (title, time_start) => ({ title, time_start });

test("search rounds the position and asks for both picture products", () => {
  const url = new URL(pictureSearch(83.8432, 21.7614));
  assert.equal(url.searchParams.get("point"), "83.8,21.8");
  assert.deepEqual(url.searchParams.getAll("short_name"), ["HLSS30", "HLSL30"]);
});

test("the picture list is newest first without repeats or unknown records", () => {
  const list = readPictures({ feed: { entry: [
    entry("HLS.S30.T44QQK.2026345T050211.v2.0", "2026-12-10T05:02:11.000Z"),
    entry("HLS.L30.T44QQK.2026350T044312.v2.0", "2026-12-16T04:43:12.000Z"),
    entry("HLS.S30.T44QRK.2026345T050211.v2.0", "2026-12-10T05:12:11.000Z"),
    entry("OTHER.2026345", "2026-12-20T05:12:11.000Z"),
    entry("HLS.S30.T44QRK.2026345T050211.v2.0", "../../bad"),
  ] } });
  assert.deepEqual(list, [{ product: "L30", date: "2026-12-16" }, { product: "S30", date: "2026-12-10" }]);
  assert.match(pictureTiles(list[0]), /HLS_L30_.*\/2026-12-16\//);
  assert.throws(() => readPictures({ errors: [] }));
});

test("a close view needs one coarse tile, and a tile edge needs its neighbours", () => {
  const near = viewTiles({ west: 83.7, east: 83.95, south: 21.7, north: 21.83 }, 12);
  assert.equal(near.length, 1);
  assert.deepEqual([near[0].z, near[0].x, near[0].y], [8, 187, 112]);
  assert.ok(near[0].width > 20 && near[0].height > 10);
  const across = viewTiles({ west: -.2, east: .2, south: -.2, north: .2 }, 11);
  assert.equal(across.length, 4);
  assert.ok(across.every(tile => tile.left + tile.width <= 256 && tile.top + tile.height <= 256));
});

test("a sharp picture is one day, asked for around a rounded position", () => {
  const url = new URL(sharpSearch(83.8432, 21.7614));
  assert.equal(url.searchParams.get("bbox"), "83.75,21.75,83.85,21.85");
  assert.equal(url.searchParams.get("sortby"), "-datetime");
  const scene = datetime => ({ properties: { datetime } });
  assert.deepEqual(readSharpPictures({ features: [scene("2026-12-10T05:02:11.024Z"), scene("2026-12-12T05:02:11.024Z"),
    scene("2026-12-10T05:02:25.024Z"), scene("../../bad"), {}] }), [{ product: "S2", date: "2026-12-12" }, { product: "S2", date: "2026-12-10" }]);
  assert.throws(() => readSharpPictures({ code: "error" }));
  assert.match(JSON.stringify(sharpDay("2026-12-12").body), /2026-12-12T00:00:00Z","2026-12-12T23:59:59Z/);
  assert.match(sharpTileUrl("a/b", 13, 5757, 3676, 2), /mosaic\/a%2Fb\/tiles\/WebMercatorQuad\/13\/5757\/3676@2x\.webp\?/);
});

test("the check of a sharp picture stays within the zooms it has", () => {
  const view = { west: 83.7, east: 83.95, south: 21.7, north: 21.83 };
  for (const [zoom, z] of [[9.5, 9], [11, 9], [12, 10], [13, 11], [16, 11]]) {
    assert.ok(viewTiles(view, zoom, "S2").every(tile => tile.z === z));
  }
});

test("quality separates gaps, cloud and clear ground", () => {
  const pixels = (...values) => new Uint8ClampedArray(values.flat());
  const ground = [80, 90, 60, 255], cloud = [230, 230, 230, 255], gap = [0, 0, 0, 0];
  assert.ok(isFull(pictureQuality([pixels(ground, ground)])));
  assert.deepEqual(pictureQuality([pixels(ground, gap), pixels(cloud, gap)]), { covered: .5, bright: .5 });
  assert.ok(!isFull(pictureQuality([])));
  assert.ok(stillFits({ covered: .7, bright: .1 }, { covered: .6, bright: 0 }));
  assert.ok(!stillFits({ covered: .7, bright: .1 }, { covered: 1, bright: 0 }));
  assert.ok(!stillFits({ covered: 1, bright: .4 }, { covered: 1, bright: 0 }));
});

test("the detailed picture gives a day, only a year, or nothing for the tiles in use", () => {
  const source = (SRC_DATE, from = 12) => ({ features: [
    { attributes: { SRC_DATE, MinMapLevel: from, MaxMapLevel: 18 } },
    { attributes: { SRC_DATE: null, MinMapLevel: 0, MaxMapLevel: from - 1 } },
  ] });
  assert.equal(readDetailedDate(source(20250821), 17), "2025-08-21");
  assert.equal(readDetailedDate(source(20180101), 17), "2018");
  assert.equal(readDetailedDate(source(20250821), 11), "");
  assert.equal(readDetailedDate({ features: [] }, 17), "");
  assert.throws(() => readDetailedDate({ error: { code: 400 } }, 17));
});

test("nearby views share one question about the date, and the key stays whole", () => {
  assert.equal(detailedSource(77.91612, 11.81249), detailedSource(77.9158, 11.8121));
  assert.equal(new URL(detailedCheck("a|b.c")).searchParams.get("token"), "a|b.c");
  assert.equal(new URL(detailedTiles("a|b.c")).searchParams.get("token"), "a|b.c");
});
