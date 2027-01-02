import assert from 'node:assert/strict';
import { test } from 'node:test';
import { problem } from './lint-colors.mjs';
import { resolve, themes, tokens, webAge } from './theme.mjs';

const rgb = hex => hex.match(/[\da-f]{2}/gi).map(channel => parseInt(channel, 16));
const composite = (foreground, background, opacity) =>
  background.map((channel, i) => foreground[i] * opacity + channel * (1 - opacity));
const linearRgb = rgb => rgb.map(component => {
  const channel = component / 255;
  return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
});
const dot = (a, b) => a.reduce((sum, value, i) => sum + value * b[i], 0);
const luminance = srgb => dot(linearRgb(srgb), [0.2126, 0.7152, 0.0722]);

function passes(label, foreground, background, minimum) {
  const lum = [foreground, background].map(value => luminance(typeof value === 'string' ? rgb(value) : value));
  const ratio = (Math.max(...lum) + 0.05) / (Math.min(...lum) + 0.05);
  assert.ok(ratio >= minimum, `${label}: ${ratio.toFixed(2)}:1, expected at least ${minimum}:1`);
}

for (const theme of themes) {
  test(`${theme}: interface text, focus and control boundaries`, () => {
    const role = name => resolve(`semantic.color.${name}`, theme);
    const overlay = resolve('components.overlay.background', theme);
    for (const [name, surface] of [
      ['canvas', role('canvas')], ['input surface', role('surface')], ['raised overlay', overlay], ['selection', role('selected')],
    ]) {
      passes(`Text on ${name}`, role('text'), surface, 4.5);
      passes(`Secondary text on ${name}`, role('textSecondary'), surface, 4.5);
      passes(`Muted text on ${name}`, role('textMuted'), surface, 4.5);
      passes(`Action link on ${name}`, role('action'), surface, 4.5);
      passes(`Control boundary on ${name}`, role('controlBoundary'), surface, 3);
      passes(`Focus ring on ${name}`, role('focus'), surface, 3);
      passes(`Validation success on ${name}`, resolve('components.status.successText', theme), surface, 4.5);
      passes(`Validation error on ${name}`, role('danger'), surface, 4.5);
      passes(`Warning text on ${name}`, role('warningText'), surface, 4.5);
      passes(`Tree-cover text on ${name}`, role('treeCover'), surface, 4.5);
    }
    for (const surfaceName of ['surface', 'canvas', 'surfaceSubtle', 'surfaceRaised', 'selected', 'surfaceHover']) {
      const surface = role(surfaceName);
      for (const ink of ['text', 'textSecondary', 'action', 'danger', 'warningText', 'successText']) {
        passes(`${ink} in an agency component on ${surfaceName}`, role(ink), surface, 4.5);
      }
      passes(`Focus on ${surfaceName}`, role('focus'), surface, 3);
    }
    passes('Figure scope on the subtle surface', role('textMuted'), role('surfaceSubtle'), 4.5);
    const site = name => resolve(`components.site.${name}`, theme);
    passes('Atlas solid action label', site('onAccentSolid'), site('accentSolid'), 4.5);
    passes('Atlas current pill', role('successText'), site('okBackground'), 4.5);
    passes('Atlas delayed pill', role('warningText'), site('warnBackground'), 4.5);
    passes('Atlas error pill', role('danger'), site('errorBackground'), 4.5);
    passes('Action label', role('actionText'), role('action'), 4.5);
    passes('Action hover label', role('actionText'), role('actionHover'), 4.5);
    passes('Body text on subtle surface', role('textSecondary'), role('surfaceSubtle'), 4.5);
    passes('Body text on hover surface', role('textSecondary'), role('surfaceHover'), 4.5);
  });

  test(`${theme}: map symbol, overlay and label contrast`, () => {
    const map = tokens.map[theme];
    const forest = composite(rgb(map.forest), rgb(map.land), tokens.map.forestOpacity);
    for (const [name, surface] of Object.entries({ canvas: map.canvas, water: map.water, land: map.land, forest })) {
      passes(`Age outline against ${name}`, map.ageOutline, surface, 3);
      passes(`Density outline against ${name}`, map.densityOutline, surface, 3);
      passes(`Selection ring against ${name}`, map.selection, surface, 3);
      passes(`Hover outline against ${name}`, map.hover, surface, 3);
      passes(`Physical label against ${name}`, map.physicalLabel, surface, 4.5);
    }
    passes('Selection ring against its halo', map.selection, map.selectionHalo, 3);
    passes('Physical label against its halo', map.physicalLabel, map.labelHalo, 4.5);
    for (const fill of tokens.map.age[theme]) {
      passes('Age fill against the confidence mark cutout', fill, map.symbolCutout, 3);
    }
  });

  test(`${theme}: all eight chart series contrast with their tracks`, () => {
    assert.equal(tokens.chart.series[theme].length, 8);
    for (const [index, colour] of tokens.chart.series[theme].entries()) {
      for (const role of ['surface', 'surfaceSubtle', 'selected']) {
        passes(`Chart series ${index + 1} against ${role}`, colour, resolve(`semantic.color.${role}`, theme), 3);
      }
    }
  });
}

// Machado et al. (2009), severity 1.0, in linear sRGB.
// https://www.inf.ufrgs.br/~oliveira/pubs_files/CVD_Simulation/CVD_Simulation.html
const vision = {
  standard: [[1, 0, 0], [0, 1, 0], [0, 0, 1]],
  protanopia: [[.152286, 1.052583, -.204868], [.114503, .786281, .099216], [-.003882, -.048116, 1.051998]],
  deuteranopia: [[.367322, .860646, -.227968], [.280085, .672501, .047413], [-.01182, .04294, .968881]],
  tritanopia: [[1.255528, -.076749, -.178779], [-.078411, .930809, .147602], [.004733, .691367, .3039]],
};

function lab(linear) {
  const f = value => value > 216 / 24389 ? Math.cbrt(value) : (24389 / 27 * value + 16) / 116;
  const x = f(dot(linear, [.4124564, .3575761, .1804375]) / .95047);
  const y = f(dot(linear, [.2126729, .7151522, .0721750]));
  const z = f(dot(linear, [.0193339, .1191920, .9503041]) / 1.08883);
  return [116 * y - 16, 500 * (x - y), 200 * (y - z)];
}

test('map ramps retain distinct steps with simulated colour-vision deficiencies', () => {
  const { map } = tokens;
  for (const theme of themes) {
    const { canvas, land, water, forest } = map[theme];
    const surfaces = [rgb(canvas), rgb(land), rgb(water), composite(rgb(forest), rgb(land), map.forestOpacity)];
    for (const [model, matrix] of Object.entries(vision)) {
      for (const [name, opacity] of [['age', 1], ['density', map.density.opacity]]) {
        for (const surface of surfaces) {
          const ramp = map[name][theme].map(fill => {
            const linear = linearRgb(composite(rgb(fill), surface, opacity));
            return lab(matrix.map(row => Math.max(0, Math.min(1, dot(linear, row)))));
          });
          for (const [i, step] of ramp.entries()) {
            for (const next of ramp.slice(i + 1)) {
              const distance = Math.hypot(...step.map((channel, j) => channel - next[j]));
              assert.ok(distance >= 9, `${theme} ${model} ${name}: ΔE76 ${distance.toFixed(1)}`);
            }
            if (i > 0) {
              const direction = (name === 'age' ? theme === 'light' : theme === 'dark') ? 1 : -1;
              const minimum = name === 'age' ? 4 : 10;
              assert.ok((step[0] - ramp[i - 1][0]) * direction >= minimum,
                `${theme} ${model} ${name}: successive lightness steps`);
            }
          }
        }
      }
    }
    assert.equal(map.age[theme].length, map.age.steps.length);
    assert.equal(map.age.hours.length, map.age.steps.length - 1);
    assert.equal(map.density[theme].length, map.density.thresholds.length);
  }
});

test('the web draws hotspot age in the public site\'s three groups and colours', () => {
  for (const theme of themes) {
    const look = tokens.look.color[theme];
    assert.deepEqual(webAge(theme), [look.fire, look.fire, look.fireDays, look.fireWeek]);
    assert.equal(webAge(theme).length, tokens.map.age.steps.length);
    assert.equal(resolve('semantic.color.canvas', theme), tokens.look.palette[theme].canvas);
    assert.equal(resolve('components.site.accentSolid', theme), look.button);
  }
});

test('layout roles resolve independently of colour theme', () => {
  for (const theme of themes) {
    for (const [mode, control, row] of [['comfortable', 40, 48], ['compact', 32, 36]]) {
      assert.equal(resolve('components.tableRow.height', theme, mode), row);
      assert.equal(resolve('components.filterChip.height', theme, mode), control);
      assert.equal(resolve('components.mapControl.height', theme, mode), control);
    }
    assert.equal(resolve('web.radiusPx.control', theme), 8);
    assert.equal(resolve('components.overlay.radius', theme), 6);
    assert.equal(resolve('web.radiusPx.card', theme), 8);
    assert.equal(resolve('web.radiusPx.panel', theme), 10);
    assert.equal(resolve('components.filterChip.radius', theme), 4);
    assert.equal(resolve('semantic.focusPx.width', theme), 3);
    assert.equal(resolve('semantic.focusPx.offset', theme), 2);
  }
});

test('the logo copper is reserved for the mark', () => {
  const { logo, ...otherTokens } = tokens;
  assert.doesNotMatch(JSON.stringify(otherTokens), new RegExp(logo.hotspot, 'i'));
});

test('the lint rejects raw colours and primitive references in feature code', () => {
  for (const source of [
    'fill: #abc;', 'color: lab(50 30 0);', 'outline: 2px solid rebeccapurple;',
    'class="bg-[white]"', 'var(--primitive-palette-ink)', 'class="text-primitive-palette-ink"',
    "import tokens from '../../../docs/design-system/tokens.json';",
  ]) {
    assert.ok(problem('apps/web/src/feature.ts', source), source);
  }
  for (const source of ['const Color(0xFF000000)', 'Colors.red', 'Color.fromRGBO(0,0,0,0.5)', "'rgba(0,0,0,0)'"]) {
    assert.ok(problem('apps/mobile/lib/feature.dart', source), source);
  }
  assert.equal(problem('apps/web/src/feature.css', 'color: var(--color-focus)'), undefined);
  assert.equal(problem('apps/mobile/lib/feature.dart', 'canvas.drawColor(Colors.white, BlendMode.src); // fixed-colour: signature paper'), undefined);
  assert.ok(problem('apps/mobile/lib/feature.dart', 'canvas.drawColor(Colors.white, BlendMode.src); // fixed-colour:'));
  assert.equal(problem('apps/mobile/lib/feature.dart', 'Colors.transparent'), undefined);
  assert.equal(problem('apps/web/src/tokens.css', '--primitive-palette-ink: #111111'), undefined);
});
