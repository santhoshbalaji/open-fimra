import { parseTemplate, RecursiveAstVisitor, TmplAstBoundAttribute, TmplAstBoundText, TmplAstText, TmplAstTextAttribute } from '@angular/compiler';
import ts from 'typescript';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const starterForms = '../../packages/starter-pack/forms';
const sourcePaths = ['src', 'public/locales', starterForms];
const files = (await Promise.all(sourcePaths.map(async directory => {
  const entries = await readdir(join(root, directory), { recursive: true, withFileTypes: true });
  return Promise.all(entries
    .filter(file => file.isFile() && /\.(css|html|json|mjs|ts)$/.test(file.name) && !file.name.endsWith('.spec.ts'))
    .map(async file => {
      const path = join(file.parentPath, file.name);
      return [relative(root, path), await readFile(path, 'utf8')];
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
const wording = /(?<![\w/-])alerts?(?![\w/-])|अलर्ट/iu;
const landCover = /^(?:forest|non[- ]forest(?: land)?|forest land)$|\b(?:inside (?:the )?forest|outside (?:the )?forest|(?:the )?forest edge)\b/iu;
const labelAttributes = new Set(['aria-label', 'aria-description', 'alt', 'placeholder', 'title', 'label', 'heading']);

function checkWording(value, report) {
  if (wording.test(value)) report('Use case wording in visible text');
  if (landCover.test(value.trim())) report('Use tree cover wording for land cover');
}

class LabelExpressions extends RecursiveAstVisitor {
  constructor(report) {
    super();
    this.report = report;
  }

  visitLiteralPrimitive(node) {
    if (typeof node.value === 'string') checkWording(node.value, this.report);
  }

  visitInterpolation(node) {
    for (const text of node.strings) checkWording(text, this.report);
    super.visitInterpolation(node);
  }

  visitConditional(node) {
    node.trueExp.visit(this);
    node.falseExp.visit(this);
  }

  visitBinary(node) {
    if (['+', '||', '??'].includes(node.operation)) node.left.visit(this);
    if (['+', '||', '??', '&&'].includes(node.operation)) node.right.visit(this);
  }

  visitCall(node) {
    if (['msg', 'translate'].includes(node.receiver.name)) node.args[0]?.visit(this);
  }
}

function checkTemplate(template, file, fail, offset = 0) {
  function inspect(node) {
    const at = node.sourceSpan?.start.offset ?? 0;
    const report = problem => fail(offset + at, problem);
    if (node instanceof TmplAstText ||
        (node instanceof TmplAstTextAttribute && labelAttributes.has(node.name))) {
      checkWording(node.value, report);
    } else if (node instanceof TmplAstBoundText ||
        (node instanceof TmplAstBoundAttribute && labelAttributes.has(node.name))) {
      node.value.visit(new LabelExpressions(report));
    }
    for (const property of ['children', 'branches', 'cases', 'attributes', 'inputs']) {
      node[property]?.forEach(inspect);
    }
    for (const property of ['empty', 'placeholder', 'loading', 'error']) {
      if (node[property]) inspect(node[property]);
    }
  }
  parseTemplate(template, file).nodes.forEach(inspect);
}

function checkMessages(source, file, fail) {
  const script = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  function checkMessage(node) {
    if (ts.isStringLiteralLike(node)) {
      checkWording(node.text, problem => fail(node.getStart(script), problem));
    } else if (ts.isConditionalExpression(node)) {
      checkMessage(node.whenTrue);
      checkMessage(node.whenFalse);
    }
  }
  function walk(node) {
    if (ts.isPropertyAssignment(node) && node.name.getText(script) === 'template' && ts.isStringLiteralLike(node.initializer)) {
      checkTemplate(node.initializer.text, file, fail, node.initializer.getStart(script) + 1);
    } else if (ts.isCallExpression(node) && node.arguments.length &&
               (ts.isIdentifier(node.expression) || ts.isPropertyAccessExpression(node.expression))) {
      const name = ts.isIdentifier(node.expression) ? node.expression.text : node.expression.name.text;
      if (name === 'msg' || name === 'translate') checkMessage(node.arguments[0]);
    }
    ts.forEachChild(node, walk);
  }
  walk(script);
}

function checkCatalog(value, isStarterForm, report, path = []) {
  if (typeof value === 'string') {
    if (!isStarterForm || path.at(-1) === 'en' || path.at(-1) === 'hi') {
      checkWording(value, problem => report(`${problem} at ${path.join('.')}`));
    }
  } else if (value && typeof value === 'object') {
    for (const [key, child] of Object.entries(value)) checkCatalog(child, isStarterForm, report, [...path, key]);
  }
}

const problems = [];
for (const [file, source] of files) {
  const fail = (index, problem) => problems.push(`${file}:${source.slice(0, index).split('\n').length} ${problem}`);
  if (file.endsWith('.html')) checkTemplate(source, file, fail);
  if (file.endsWith('.ts')) checkMessages(source, file, fail);
  if (file.endsWith('.json')) checkCatalog(JSON.parse(source), file.startsWith(starterForms), problem => fail(0, problem));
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
  console.log(`Checked Atlas custom properties, status icons and wording in ${files.length} agency web files.`);
}
