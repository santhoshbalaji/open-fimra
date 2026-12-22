import assert from "node:assert/strict";
import test from "node:test";
import { isFull, pictureQuality, pictureSearch, pictureTiles, readPictures, stillFits, viewTiles }
  from "../src/lib/fire-map/satellite.ts";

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
