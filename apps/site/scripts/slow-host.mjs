import { cp, readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fixtureTime } from "./fire-map-fixture.mjs";
import { serveDist } from "./serve-dist.mjs";

/**
 * Serve the site with a data host that can be slow. Cloudflare holds the pictures for the map, so only
 * the other files wait: for some milliseconds, for ever, or until the server fails.
 */
export async function slowHost(directory, published) {
  const state = { wait: 0, fail: false, only: "" };
  const asked = [];
  let open = [];
  const site = await serveDist({ base: "/", directory, published: () => published, hold: async path => {
    if (path.endsWith(".pmtiles") || state.only && !path.includes(state.only)) return;
    asked.push(path);
    if (state.fail) throw Object.assign(new Error("The data host fails"), { status: 503 });
    if (state.wait === Infinity) await new Promise(resolve => { open.push(resolve); });
    else if (state.wait) await new Promise(resolve => setTimeout(resolve, state.wait));
  } });
  return { ...site, asked,
    set(next) {
      Object.assign(state, { wait: 0, fail: false, only: "" }, next);
      asked.length = 0;
      for (const resolve of open) resolve();
      open = [];
    },
    async close() {
      this.set({});
      site.server.closeAllConnections();
      await new Promise(resolve => site.server.close(resolve));
    } };
}

/** Add a publication that is some hours newer than the one in the fixture. */
export async function publishNewer(published, hours) {
  const pointer = JSON.parse(await readFile(join(published, "latest.json"), "utf8"));
  const version = "synthetic-newer", time = new Date(+fixtureTime + hours * 3_600_000).toISOString();
  const update = text => text.replaceAll(pointer.version, version).replaceAll(`"as_of":"${pointer.map_as_of}"`, `"as_of":"${time}"`);
  const folder = join(published, "v", version);
  await cp(join(published, "v", pointer.version), folder, { recursive: true });
  for (const name of await readdir(folder, { recursive: true })) {
    if (name.endsWith(".json")) await writeFile(join(folder, name), update(await readFile(join(folder, name), "utf8")));
  }
  const next = update(JSON.stringify({ ...pointer, map_as_of: time, generated_at: time }));
  for (const name of ["latest.json", "areas/latest.json"]) await writeFile(join(published, name), next);
}
