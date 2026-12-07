import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const sourcePaths = ['src', 'public/locales'];
const files = (await Promise.all(sourcePaths.map(async directory => {
  const entries = await readdir(join(root, directory), { recursive: true, withFileTypes: true });
  return Promise.all(entries
    .filter(file => file.isFile() && /\.(css|html|json|mjs|ts)$/.test(file.name) && !file.name.endsWith('.spec.ts'))
    .map(async file => {
      const path = join(file.parentPath, file.name);
      return [path.slice(root.length + 1), await readFile(path, 'utf8')];
    }));
}))).flat();

// Tailwind supplies its own theme variables. Angular style bindings and local
// Tailwind arbitrary properties can also supply component-scoped values.
const dependencies = await Promise.all([
  'tailwindcss/theme.css',
  '@spartan-ng/brain/hlm-tailwind-preset.css'
].map(path => readFile(join(root, 'node_modules', path), 'utf8')));
const declarations = /(--[a-z][\w-]*)\s*:|@property\s+(--[\w-]+)|\[style\.(--[\w-]+)\]|\.setProperty\(['"](--[\w-]+)['"]/gi;
const defined = new Set([...files.map(([, source]) => source), ...dependencies]
  .flatMap(source => [...source.matchAll(declarations)].map(match => match.slice(1).find(Boolean))));
const problems = [];
for (const [file, source] of files) {
  const fail = (index, problem) => problems.push(`${file}:${source.slice(0, index).split('\n').length} ${problem}`);
  for (const match of source.matchAll(/\bvar\(\s*(--[\w-]+)\s*(?=[,)])/g)) {
    if (!defined.has(match[1])) fail(match.index, `Undefined custom property ${match[1]}`);
  }
  for (const match of source.matchAll(/[✓✔✕✖✗✘⚠◷○●▲■⊘☁◉◈◆▣▧]|&(?:#0*(?:1000[03]|1001[57]|9888|967[59]|9650|9632)|#x0*(?:271[345678]|26a0|25c[fb]|25b2|25a0));/giu)) {
    fail(match.index, 'Use an SVG status icon');
  }
}
if (problems.length) {
  console.error(problems.join('\n'));
  process.exitCode = 1;
} else {
  console.log(`Checked Atlas custom properties and status icons in ${files.length} agency web files.`);
}
