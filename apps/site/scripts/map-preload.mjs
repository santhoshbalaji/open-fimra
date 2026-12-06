import { readFile, writeFile } from "node:fs/promises";

export function mapPreload() {
  let base;
  let mapLibre;
  return {
    name: "map-preload",
    hooks: {
      "astro:config:done": ({ config }) => { base = config.base.replace(/\/$/, ""); },
      "astro:build:setup": ({ target, updateConfig }) => {
        if (target !== "client") return;
        updateConfig({ plugins: [{
          name: "map-preload",
          generateBundle(_, bundle) {
            mapLibre = Object.values(bundle).find(output => output.type === "chunk" &&
              output.moduleIds.some(id => id.includes("/node_modules/maplibre-gl/dist/maplibre-gl.js")))?.fileName;
          },
        }] });
      },
      "astro:build:done": async ({ dir }) => {
        const page = new URL("map/index.html", dir);
        const html = await readFile(page, "utf8");
        const placeholder = 'name="fire-map-modulepreload" content=""';
        if (!html.includes(placeholder)) return;
        if (!mapLibre) throw new Error("The Fire Map build is missing its MapLibre chunk");
        await writeFile(page, html.replace(placeholder, `name="fire-map-modulepreload" content="${base}/${mapLibre}"`));
      },
    },
  };
}
