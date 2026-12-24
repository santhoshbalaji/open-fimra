import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../src/", import.meta.url));
const sources = (await readdir(root, { recursive: true, withFileTypes: true }))
  .filter(file => file.isFile() && /\.(astro|css|[cm]?js|ts|svg)$/.test(file.name));
const files = await Promise.all(sources.map(async file => {
  const path = join(file.parentPath, file.name);
  return [path.slice(root.length), await readFile(path, "utf8")];
}));

const defined = new Set(files.flatMap(([, source]) =>
  [...source.matchAll(/(--[a-z][\w-]*)\s*:|\.setProperty\(["'](--[a-z][\w-]*)["']/gi)].map(match => match[1] ?? match[2])));
const palettes = new Set(["lib/fire-map/recurrence-colours.ts", "lib/fire-map/outlook.ts"]);
const retainedClasses = new Set([
  "surface-card", "data-table", "chart-table",
  "rule-card", "download-card", "overview-card", "rights-table", "colour-table", "measure-table",
]);
const tableBuilders = new Set(["components/ui/DataTable.astro", "lib/portal/dom.ts"]);
const problems = [];
for (const [path, source] of files) {
  const fail = (index, issue) => problems.push(`${path}:${source.slice(0, index).split("\n").length} ${issue}`);
  for (const match of source.matchAll(/\bvar\(\s*(--[\w-]+)(?=\s*[,)]|\$\{)/g)) {
    const name = match[1];
    const dynamic = source.slice(match.index + match[0].length).startsWith("${");
    const covered = dynamic ? [...defined].some(token => token.startsWith(name)) : defined.has(name);
    if (!covered) fail(match.index, `Undefined custom property ${name}`);
    if (path !== "tokens.css" && name.startsWith("--primitive-")) fail(match.index, `Use a semantic role in place of ${name}`);
  }
  if (!["tokens.css", "look/tokens.css"].includes(path) && !palettes.has(path)) {
    for (const match of source.matchAll(/(?<![\w-])#(?:[\da-f]{3,4}|[\da-f]{6}|[\da-f]{8})\b|\b(?:rgba?|hsla?|oklch|oklab|lch|lab|hwb|color)\(\s*(?=[\d.])/gi)) {
      fail(match.index, `Raw colour ${match[0]}`);
    }
  }
  for (const match of source.matchAll(/[✓✔✕✖⚠◷○●▲■⊘☁◉◈◆▣▧]/gu)) {
    fail(match.index, "Use an SVG status icon");
  }
  const style = path.endsWith(".astro") ? [...source.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/g)] : [];
  const blocks = path.endsWith(".css") && path !== "tokens.css" ? [[source, source]] : style;
  for (const block of blocks) {
    for (const match of block[1].matchAll(/\.([\w-]+-(?:card|table))\b/g)) {
      if (!retainedClasses.has(match[1])) fail((block.index ?? 0) + match.index, `Use SurfaceCard or DataTable in place of .${match[1]}`);
    }
  }
  if (!tableBuilders.has(path)) {
    for (const match of source.matchAll(/<table\b|(?:createElement|element)\(["']table["']/g)) {
      fail(match.index, "Use the canonical DataTable markup");
    }
  }
}

// A global style in one page part must not change a class that every page shares.
const shared = files.find(([path]) => path === join("look", "look.css"))?.[1] ?? "";
const plainClasses = source => [...source.matchAll(/^\s*\.([\w-]+)(?=\s*\{)/gm)];
const sharedClasses = new Set(plainClasses(shared).map(match => match[1]));
if (!sharedClasses.size) problems.push("look/look.css has no shared classes to check");
for (const [path, source] of files) {
  for (const block of source.matchAll(/<style is:global>([\s\S]*?)<\/style>/g)) {
    for (const match of plainClasses(block[1])) {
      if (sharedClasses.has(match[1])) problems.push(`${path} global style changes the shared class .${match[1]}`);
    }
  }
}

// Inline links must not leave a space before the punctuation that follows them.
const link = files.find(([path]) => path === join("components", "ui", "Link.astro"))?.[1] ?? "";
if (/\s$/.test(link)) problems.push("components/ui/Link.astro must end at </a> with no trailing whitespace");
const dist = fileURLToPath(new URL("../dist/", import.meta.url));
const built = await readdir(dist, { recursive: true, withFileTypes: true }).catch(() => []);
for (const file of built.filter(entry => entry.isFile() && entry.name.endsWith(".html"))) {
  const path = join(file.parentPath, file.name);
  const html = await readFile(path, "utf8");
  for (const match of html.matchAll(/<\/a>\s+[.,;:)]/g)) {
    problems.push(`${path.slice(dist.length)} space before punctuation after a link: ${html.slice(Math.max(0, match.index - 40), match.index + match[0].length)}`);
  }
}

if (problems.length) {
  console.error(problems.join("\n"));
  process.exitCode = 1;
} else {
  console.log(`Checked Atlas tokens and canonical components in ${files.length} site source files.`);
}
