import { existsSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const noticeFile = /^(?:licen[cs]e|notice|copying|copyright(?:notice)?)(?:[._-].*)?$/i;
// These npm tarballs omit licence files. Keep the upstream text with the build.
const releaseNotices = new Map([
  ["pmtiles@4.5.0", "pmtiles-4.5.0.txt"],
  ["@bokuweb/zstd-wasm@0.0.27", "zstd-wasm-0.0.27.txt"],
]);

function packageRoot(name, parent) {
  const require = createRequire(join(parent, "package.json"));
  const root = require.resolve.paths(name)?.map(path => join(path, name))
    .find(path => existsSync(join(path, "package.json")));
  if (!root) throw new Error(`Could not find the installed licences for ${name}`);
  return root;
}

function licenceText(root, { name, version }) {
  const files = readdirSync(root).filter(file => noticeFile.test(file)).sort();
  if (files.length) return files.map(file => readFileSync(join(root, file), "utf8").trim()).join("\n\n");
  if (name === "murmurhash-js") {
    const licence = readFileSync(join(root, "README.md"), "utf8").split("## License (MIT)")[1];
    if (licence?.trim()) return licence.trim();
  }
  const releaseNotice = releaseNotices.get(`${name}@${version}`);
  if (releaseNotice) return readFileSync(new URL("./licenses/" + releaseNotice, import.meta.url), "utf8").trim();
  throw new Error(`No licence text for ${name}@${version}`);
}

export function thirdPartyLicences() {
  const packages = new Map();
  const expanded = new Set();

  function include(directory, prebundled = false) {
    const root = realpathSync(directory);
    const metadata = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
    const key = `${metadata.name}@${metadata.version}`;
    if (!packages.has(key)) packages.set(key, licenceText(root, metadata));
    // MapLibre ships a prebundled distribution, so its modules are not
    // individually visible to Vite. Include its installed runtime dependencies.
    if ((prebundled || metadata.name === "maplibre-gl") && !expanded.has(root)) {
      expanded.add(root);
      const names = Object.keys(metadata.dependencies ?? {}).filter(name => !name.startsWith("@types/"));
      if (metadata.name === "maplibre-gl") names.push("tslib");
      for (const name of names) include(packageRoot(name, root), true);
    }
  }

  return {
    name: "third-party-licences",
    hooks: {
      "astro:build:setup": ({ target, updateConfig }) => {
        if (target !== "client") return;
        updateConfig({ plugins: [{
          name: "third-party-licences",
          generateBundle(_, bundle) {
            for (const output of Object.values(bundle)) {
              if (output.type !== "chunk") continue;
              for (const id of Object.keys(output.modules)) {
                if (id.startsWith("\0")) continue;
                const root = id.match(/^(.*\/node_modules\/(?:@[^/]+\/)?[^/]+)\//)?.[1];
                if (root) include(root);
              }
            }
          },
        }] });
      },
      "astro:build:done": async ({ dir }) => {
        // The published orbital coordinates are generated with satellite.js.
        const site = fileURLToPath(new URL("../", import.meta.url));
        include(packageRoot("satellite.js", site));
        const output = new URL("licenses/", dir);
        await mkdir(output, { recursive: true });
        const sections = [...packages.keys()].sort().map(key => `${key}\n${packages.get(key)}`);
        await writeFile(new URL("third-party.txt", output),
          ["Open FIMRA public site – third-party software licences", ...sections].join("\n\n") + "\n");
      },
    },
  };
}
