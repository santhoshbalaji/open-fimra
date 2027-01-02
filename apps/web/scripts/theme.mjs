import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const tokens = JSON.parse(readFileSync(new URL('../../../docs/design-system/tokens.json', import.meta.url), 'utf8'));
export const themes = ['light', 'dark'];
const modes = Object.keys(tokens.density).filter(name => name !== 'touchTargetMinPx');
const kebab = name => name.replace(/[A-Z]/g, letter => '-' + letter.toLowerCase());
const entries = (group, values, format = value => value) => Object.entries(values)
  .map(([key, value]) => [`${group}-${kebab(key)}`, format(value, key)]);
const numbered = (group, values) => values.map((value, i) => [`${group}-${i + 1}`, value]);
const variable = name => `var(--${name})`;

// The web app takes the public site's look over the shared primitives; the site and the phone app keep theirs.
const webPalette = theme => ({ ...tokens.primitives.palette[theme], ...tokens.look.palette[theme], ...tokens.web.palette[theme] });
const webMap = theme => ({ ...tokens.map[theme],
  ...Object.fromEntries(Object.entries(tokens.web.map).map(([key, path]) => [key, resolve(path, theme)])) });
export const webAge = theme => tokens.web.age.colours.map(path => resolve(path, theme));

export function resolve(path, theme, density = 'comfortable') {
  const parts = path.split('.');
  let value;
  if (parts[0] === 'look') value = parts[1] === 'type' ? tokens.look.type[parts[2]] : tokens.look[parts[1]][theme][parts[2]];
  else if (parts[0] === 'map' && parts.length === 2) value = webMap(theme)[parts[1]];
  else if (parts[0] === 'primitives' && parts[1] === 'palette') value = webPalette(theme)[parts[2]];
  else {
    if (parts[0] === 'map') parts.splice(1, 0, theme);
    if (parts[0] === 'density' && parts[1] === 'controlMode') parts[1] = density;
    value = parts.reduce((obj, key) => obj?.[key], tokens);
  }
  if (value === undefined) throw new Error(`Unknown token: ${path} (${theme})`);
  return typeof value === 'string' && /^(primitives|semantic|density|web|look)\./.test(value) ? resolve(value, theme, density) : value;
}

function reference(path) {
  const [group, type, key] = path.split('.');
  if (group === 'map') return variable(`map-${kebab(type)}`);
  if (group === 'look') return variable(`${type === 'palette' ? 'primitive-palette' : 'look'}-${kebab(key)}`);
  if (group === 'density') return variable(`density-${kebab(key)}`);
  const prefix = { color: 'role', palette: 'primitive-palette', status: 'role-status',
    radiusPx: 'role-radius', elevation: 'role-shadow', focusPx: 'focus', motionMs: 'motion' }[type];
  if (!prefix) throw new Error(`Cannot emit a CSS alias for ${path}`);
  const name = `${prefix}-${kebab(key)}`;
  if (group !== 'primitives' || prefix.startsWith('primitive-')) return variable(name);
  return variable(`primitive-${name.replace(/^role-/, '')}`);
}

function rule(selector, declarations) {
  return [`${selector} {`, ...declarations.map(([name, value]) => `  --${name}: ${value};`), '}'];
}

const palette = theme => [
  ...entries('primitive-palette', webPalette(theme)),
  ...entries('look', tokens.look.color[theme]),
  ...entries('map', webMap(theme)),
  ...numbered('map-age', webAge(theme)),
  ...numbered('chart-series', tokens.chart.series[theme]),
];
const px = value => `${value}px`;
const rem = value => `${value / tokens.web.remBasePx}rem`;
const ms = value => `${value}ms`;
const componentEntries = Object.entries(tokens.components).filter(([name]) => name !== 'site').flatMap(([name, values]) =>
  entries(kebab(name), values, reference));
const densityScoped = componentEntries.filter(([, value]) => value.startsWith('var(--density-'));
const byTheme = fn => Object.fromEntries(themes.map(theme => [theme, fn(theme)]));
const siteFontEntries = [
  ['type-family', tokens.primitives.font.sans],
  ['type-mono', tokens.primitives.font.siteMono],
  ['type-numeric', tokens.primitives.font.numeric],
];
const webFontEntries = siteFontEntries.map(entry => entry[0] === 'type-family' ? ['type-family', tokens.look.type.family] : entry);
const editorialTypeEntries = (steps, editorial) => [
  ...Object.entries(steps).flatMap(([name, step]) => entries(`type-${kebab(name)}`, {
    ...step, trackingEm: `${step.trackingEm}em`,
  })),
  ['type-editorial', editorial],
  ['type-devanagari', tokens.primitives.font.devanagari],
  ['type-devanagari-line-height', tokens.primitives.font.devanagariLineHeight],
];
const webTypeStep = key => tokens.web.type[key] ?? resolve(tokens.semantic.type[key], 'light');
const lengthOrReference = value => typeof value === 'number' ? px(value) : reference(value);
const spaceEntries = entries('space', Object.fromEntries(tokens.primitives.spacePx.steps.map(step => [step, step])), px);
const motionEntries = [
  ...entries('primitive-motion', tokens.primitives.motionMs, ms),
  ...entries('motion', tokens.semantic.motionMs, reference),
  ...entries('ease', tokens.primitives.motionEasing),
];
const reducedMotion = Object.keys(tokens.semantic.motionMs).filter(name => name !== 'reduced')
  .map(name => [`motion-${kebab(name)}`, variable('motion-reduced')]);

function css() {
  return [
    '/* Generated from tokens.json by scripts/theme.mjs. */',
    ...rule(':root', [
      ...palette('light'),
      ...entries('primitive-status', tokens.primitives.status),
      ...entries('primitive-radius', tokens.primitives.radiusPx, px),
      ...entries('primitive-focus', tokens.primitives.focusPx, px),
      ...motionEntries,
      ...entries('primitive-shadow', tokens.primitives.elevation),
      ...entries('role', tokens.semantic.color, reference),
      ...entries('role-status', tokens.semantic.status, reference),
      ...entries('role-radius', { ...tokens.semantic.radiusPx, ...tokens.web.radiusPx }, lengthOrReference),
      ['radius-tag', reference('primitives.radiusPx.micro')],
      ['rule', px(tokens.primitives.hairlinePx)],
      ...entries('role-shadow', { ...tokens.semantic.elevation, ...tokens.web.elevation }, reference),
      ...entries('target', tokens.density.touchTargetMinPx, px),
      ...webFontEntries,
      ...editorialTypeEntries({ ...tokens.primitives.font.siteSteps, ...tokens.web.siteSteps }, tokens.look.type.editorial),
      ...entries('atlas', {
        action: tokens.components.site.accentSolid,
        actionText: tokens.components.site.onAccentSolid,
        successBackground: tokens.components.site.okBackground,
        warningBackground: tokens.components.site.warnBackground,
        errorBackground: tokens.components.site.errorBackground,
        shadowFloat: tokens.web.elevation.menu,
        shadowPanel: tokens.web.elevation.dialog,
      }, reference),
      ['page-max', rem(tokens.web.pageMaxPx)],
      ...entries('focus', tokens.semantic.focusPx, reference),
      ...spaceEntries,
      ['map-forest-opacity', tokens.map.forestOpacity],
      ...componentEntries.filter(entry => !densityScoped.includes(entry)),
    ]),
    ...rule(':root[data-theme=dark]', palette('dark')),
    ...modes.flatMap(mode => rule(`${mode === 'comfortable' ? ':root, ' : ''}[data-density=${mode}]`, [
      ...entries('density', tokens.density[mode], px), ...densityScoped,
    ])),
    ...rule('@theme static', [
      ...entries('color', tokens.semantic.color, (_, key) => variable(`role-${kebab(key)}`)),
      ...entries('color', tokens.compatibility.color, reference),
      ...entries('color', tokens.components.status, (_, key) => variable(`status-${kebab(key)}`))
        .filter(([name]) => name !== 'color-success-text'),
      ...entries('color-logo', tokens.logo),
      ...numbered('color-fire-age', tokens.web.age.colours.map((_, i) => variable(`map-age-${i + 1}`))),
      ...numbered('color-chart', tokens.chart.series.light.map((_, i) => variable(`chart-series-${i + 1}`))),
      ...entries('shadow', tokens.semantic.elevation, (_, key) => variable(`role-shadow-${kebab(key)}`)).filter(([name]) => !name.endsWith('-dp')),
      ...entries('shadow', tokens.compatibility.shadow, reference),
      ...entries('radius', tokens.semantic.radiusPx, (_, key) => variable(`role-radius-${kebab(key)}`)),
      ['font-sans', variable('type-family')],
      ['font-mono', variable('type-mono')],
      ['default-transition-timing-function', variable('ease-control')],
      ...Object.keys(tokens.semantic.type).flatMap(key => {
        const name = `text-${kebab(key)}`;
        const step = webTypeStep(key);
        return [
          [name, rem(step.sizePx)],
          [`${name}--line-height`, rem(step.lineHeightPx)],
          [`${name}--font-weight`, step.weight],
          [`${name}--letter-spacing`, `${step.trackingEm}em`],
        ];
      }),
      ['spacing', px(tokens.primitives.spacePx.base)],
      ...entries('spacing-target', tokens.density.touchTargetMinPx, (_, key) => variable(`target-${kebab(key)}`)),
      ['default-transition-duration', variable('motion-control')],
    ]),
    '@media (prefers-reduced-motion: reduce) {',
    ...rule(':root', reducedMotion).map(line => '  ' + line),
    '}',
    '/* Paper is light, so printed pages always use the light colours. */',
    '@media print {',
    ...rule(':root[data-theme=dark]', palette('light')).map(line => '  ' + line),
    '}', '',
  ].join('\n');
}

function siteCss() {
  const { primitives, semantic, components, density, map, chart } = tokens;
  const themeEntries = theme => [
    ...entries('primitive-palette', primitives.palette[theme]),
    ...entries('map', map[theme]),
    ...numbered('map-age', map.age[theme]),
    ...numbered('map-density', map.density[theme]),
    ...numbered('chart-series', chart.series[theme]),
  ];
  const grid = ({ columns, gutterPx, marginPx }) => [
    ['grid-columns', columns], ['grid-gutter', px(gutterPx)], ['grid-margin', px(marginPx)],
  ];
  return [
    '/* Generated from tokens.json by apps/web/scripts/theme.mjs. */',
    ':root { color-scheme: light; }',
    ...rule(':root', [
      ...themeEntries('light'),
      ...entries('role', semantic.color, reference),
      ...entries('radius', { xs: 'primitives.radiusPx.micro', sm: 'primitives.radiusPx.small',
        md: 'primitives.radiusPx.medium', lg: 'primitives.radiusPx.large', pill: 'primitives.radiusPx.pill' }, reference),
      ...numbered('fire-ramp', map.fireRamp),
      ...entries('primitive-radius', primitives.radiusPx, px),
      ...entries('primitive-focus', primitives.focusPx, px),
      ...entries('focus', semantic.focusPx, reference),
      ...entries('site', components.site, path => path === 'primitives.hairlinePx' ? px(primitives.hairlinePx) : reference(path)),
      ...siteFontEntries,
      ...spaceEntries,
      ...motionEntries,
      ...editorialTypeEntries(tokens.primitives.font.siteSteps, tokens.primitives.font.editorial),
      ['site-touch', px(density.touchTargetMinPx.web)],
      ['grid-max', px(primitives.grid.maxPx)],
      ...grid(primitives.grid.phone),
      ['map-density-opacity', map.density.opacity],
    ]),
    ':root[data-theme=dark] { color-scheme: dark; }',
    ...rule(':root[data-theme=dark]', themeEntries('dark')),
    '@media (prefers-color-scheme: dark) {',
    '  :root:not([data-theme]), :root[data-theme=system] { color-scheme: dark; }',
    ...rule(':root:not([data-theme]), :root[data-theme=system]', themeEntries('dark')).map(line => '  ' + line),
    '}',
    ...['tablet', 'desktop'].flatMap(size => [
      `@media (min-width: ${px(primitives.grid[size].minPx)}) {`,
      ...rule(':root', grid(primitives.grid[size])).map(line => '  ' + line),
      '}',
    ]),
    '@media (prefers-reduced-motion: reduce) {',
    ...rule(':root', reducedMotion).map(line => '  ' + line),
    '  *, *::before, *::after {',
    '    animation-duration: var(--motion-reduced) !important;',
    '    animation-iteration-count: 1 !important;',
    '    transition-duration: var(--motion-reduced) !important;',
    '    scroll-behavior: auto !important;',
    '  }',
    '}', '',
  ].join('\n');
}

function lookCss() {
  const { palette, color, type } = tokens.look;
  const themed = theme => [...entries('primitive-palette', palette[theme]), ...entries('look', color[theme])];
  const typeEntries = Object.entries(type).filter(([key]) => !['family', 'editorial', 'mono'].includes(key))
    .map(([key, value]) => [`type-${kebab(key)}`, value]);
  return [
    '/* Colours and type for the public site. Generated from tokens.json by apps/web/scripts/theme.mjs. */',
    ...rule(':root[data-look]', [...themed('light'), ['type-family', type.family], ['type-editorial', type.editorial],
      ['type-mono', type.mono], ...typeEntries]),
    ...rule(':root[data-look][data-theme=dark]', themed('dark')),
    '@media (prefers-color-scheme: dark) {',
    ...rule(':root[data-look]:not([data-theme])', themed('dark')).map(line => '  ' + line),
    '}', '',
  ].join('\n');
}

function mapValues() {
  return JSON.stringify({
    mapColours: byTheme(webMap),
    ageColours: byTheme(webAge),
    ageLabels: tokens.map.age.steps,
    ageCutoffs: tokens.map.age.hours,
    forestOpacity: tokens.map.forestOpacity,
    densityRamp: tokens.map.density,
    fireRamp: tokens.map.fireRamp,
    sourceShapes: tokens.map.sources,
    confidenceMarks: tokens.map.confidence,
  }, null, 2) + '\n';
}

function values() {
  const exports = {
    interfaceColours: byTheme(theme => Object.fromEntries(Object.entries(tokens.semantic.color)
      .map(([name, path]) => [name, resolve(path, theme)]))),
    chartSeries: tokens.chart.series,
    typeScale: Object.fromEntries(Object.entries(tokens.semantic.type).map(([name, path]) => [name, resolve(path, 'light')])),
    radii: {
      tag: tokens.primitives.radiusPx.micro,
      ...Object.fromEntries(Object.keys(tokens.web.radiusPx).map(name => [name, resolve(`web.radiusPx.${name}`, 'light')])),
    },
    density: Object.fromEntries(modes.map(mode => [mode, tokens.density[mode]])),
  };
  return [
    '// Generated from tokens.json by scripts/theme.mjs.',
    "import mapTokens from '../../../docs/design-system/map-tokens.json';",
    '',
    'export const { mapColours, ageColours, ageLabels, forestOpacity } = mapTokens;',
    ...Object.entries(exports).map(([name, value]) => `export const ${name} = ${JSON.stringify(value, null, 2)};`),
    '',
  ].join('\n');
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  for (const [path, output] of [
    ['../src/tokens.css', css()],
    ['../src/token-values.ts', values()],
    ['../../site/src/tokens.css', siteCss()],
    ['../../site/src/look/tokens.css', lookCss()],
    ['../../../docs/design-system/map-tokens.json', mapValues()],
  ]) {
    const file = new URL(path, import.meta.url);
    if (process.argv.includes('--check')) {
      if (readFileSync(file, 'utf8') !== output) throw new Error(`Run node apps/web/scripts/theme.mjs to refresh ${fileURLToPath(file)}`);
    } else writeFileSync(file, output);
  }
}
