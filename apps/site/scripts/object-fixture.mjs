import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { fixtureTime } from "./fire-map-fixture.mjs";
import { outlookClasses } from "../src/lib/fire-map/outlook.ts";

export async function writeObject(root, name, bytes) {
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const path = `o/${sha256.slice(0, 2)}/${sha256}-${basename(name)}`;
  await mkdir(dirname(join(root, path)), { recursive: true });
  await writeFile(join(root, path), bytes);
  return { path, sha256, bytes: Buffer.byteLength(bytes) };
}

async function outlookFixture(root, files) {
  const day = 86_400_000;
  const today = Math.floor(+fixtureTime / day) * day;
  const stamp = milliseconds => new Date(milliseconds).toISOString();
  const attribution = { credit: "Synthetic forecast credit", terms: "Public domain",
    url: "https://source.test/outlook", license_url: "https://source.test/terms" };
  const tile = await readFile(new URL("./fixtures/synthetic-outlook.pmtiles", import.meta.url));
  const days = [];
  const model_run_at = stamp(today - day);
  for (const offset of [0, 1, 2]) {
    const valid_at = stamp(today + offset * day);
    const name = `outlook/fwi-${valid_at.slice(0, 10)}.pmtiles`;
    files[name] = await writeObject(root, name, tile);
    days.push({ valid_at, tiles: files[name].path });
  }
  const index = { schema_version: 1, status: "available", source: "synthetic_outlook",
    model_run_at, issued_at: stamp(today + 4 * 3_600_000), retrieved_at: stamp(today + 5 * 3_600_000),
    expires_at: stamp(today + 36 * 3_600_000), grid_degrees: 0.5, regional_summaries: true,
    class_names: outlookClasses, days, attribution };
  files["outlook/index.json"] = await writeObject(root, "outlook/index.json", JSON.stringify(index));

  for (const [kind, lgd_code, name] of [["state", "999", "Demo State"], ["district", "9999", "Demo District"]]) {
    const path = `areas/${kind}/${lgd_code}/outlook.json`;
    files[path] = await writeObject(root, path, JSON.stringify({ name, lgd_code, model_run_at, attribution,
      days: days.map(({ valid_at }) => ({ valid_at, mean_fwi: 19.4, covered_share: 0.75, class_shares: [0, 1, 0, 0, 0, 0] })) }));
  }
}

export async function addressPublication(root) {
  const read = async path => JSON.parse(await readFile(join(root, path), "utf8"));
  const pointer = await read("latest.json");
  const directory = dirname(pointer.manifest);
  const area = await read(pointer.areas);
  const files = {};
  for (const name of await readdir(join(root, directory), { recursive: true })) {
    if (!/\.(json|geojson|fgb|pmtiles|csv|txt)$/.test(name) ||
        ["manifest.json", "downloads.json", "areas/index.json"].includes(name)) continue;
    files[name] = await writeObject(root, name, await readFile(join(root, directory, name)));
  }
  await outlookFixture(root, files);
  const national = new Set([area.india, ...Object.values(area.seasons)]);
  area.objects = {};
  const groups = new Map();
  for (const [name, { path }] of Object.entries(files)) {
    const [scope, kind, code, district] = name.split("/");
    if (national.has(name) || name.endsWith("/districts.json")) {
      area.objects[name] = path;
      continue;
    }
    if (scope !== "areas") continue;
    const group = kind === "recurrence" && code === "district" ? "recurrence-" + district.split(".")[0].slice(0, 2)
      : kind === "district" ? "district-" + code.slice(0, 2)
      : ["state", "search"].includes(kind) ? kind : null;
    if (!group) continue;
    if (!groups.has(group)) groups.set(group, {});
    groups.get(group)[name] = path;
  }
  area.file_indexes = {};
  for (const [group, paths] of groups) {
    const name = `areas/files/${group}.json`;
    files[name] = await writeObject(root, name, JSON.stringify(paths));
    area.file_indexes[group] = files[name].path;
  }
  files["areas/index.json"] = await writeObject(root, "index.json", JSON.stringify(area));
  const archive = Object.fromEntries(Object.entries(files).filter(([name]) => /^(daily|monthly)\//.test(name))
    .map(([name, { bytes, sha256 }]) => [name, { bytes, sha256 }]));
  files["downloads.json"] = await writeObject(root, "downloads.json", JSON.stringify(archive));
  pointer.asset_layout = 1;
  const lookup = path => files[path.slice(directory.length + 1)].path;
  for (const field of ["freshness", "rights", "points_24h", "points_7d", "areas", "state_directory", "downloads", "recurrence", "hotspot_events", "fire_groups"]) {
    pointer[field] = lookup(pointer[field]);
  }
  pointer.h3 = Object.fromEntries(Object.entries(pointer.h3).map(([r, path]) => [r, lookup(path)]));
  pointer.outlook = files["outlook/index.json"].path;
  pointer.recurrence_tiles = files["areas/recurrence/grid.pmtiles"].path;
  pointer.daily_points = Object.fromEntries(Object.entries(files).filter(([name]) => /^daily\/.*\/points\.csv$/.test(name))
    .map(([name, { path }]) => [name.split("/")[1], path]));
  await writeFile(join(root, pointer.manifest), JSON.stringify({ asset_layout: 1, files }));
  for (const path of ["latest.json", "areas/latest.json"]) await writeFile(join(root, path), JSON.stringify(pointer));
}
