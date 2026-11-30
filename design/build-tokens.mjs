#!/usr/bin/env node
// Generates design/tokens.css from design/tokens.json.
//
//   node design/build-tokens.mjs           write tokens.css
//   node design/build-tokens.mjs --check   exit 1 if tokens.css is out of date
//
// No dependencies. The output is byte-for-byte what tokens.css holds, so a diff after a
// regeneration only shows the token changes.
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const THEME_SELECTOR = {
  dark: ':root, [data-theme="dark"]',
  light: '[data-theme="light"]',
  wall: '[data-theme="wall"]',
};

const CSS_PROP = {
  fontSize: 'font-size',
  lineHeight: 'line-height',
  fontWeight: 'font-weight',
  letterSpacing: 'letter-spacing',
};

/** @param {any} json tokens.json parsed */
export function buildTokensCss(json) {
  const out = [`/* ${json.name} — generated from tokens.json. Nicht von Hand ändern. */`];
  const shadows = json.shadow.tokens;
  for (const { id } of json.color.themes) {
    out.push(`${THEME_SELECTOR[id]} {`);
    for (const t of json.color.tokens) out.push(`  --${t.name}: ${t.value[id]};`);
    for (const t of shadows) out.push(`  --${t.name}: ${t.value[id]};`);
    out.push('}');
  }
  out.push(':root {');
  for (const t of json.spacing.tokens) out.push(`  --${t.name}: ${t.value};`);
  for (const t of json.radius.tokens) out.push(`  --${t.name}: ${t.value};`);
  for (const [name, family] of Object.entries(json.type.families)) {
    out.push(`  --font-${name}: ${family};`);
  }
  out.push('}');
  for (const group of json.type.groups) {
    for (const s of group.styles) {
      const decl = [`font-family: var(--font-${group.family})`];
      for (const [key, prop] of Object.entries(CSS_PROP)) {
        if (s[key] !== undefined) decl.push(`${prop}: ${s[key]}`);
      }
      if (s.name.endsWith('label')) decl.push('text-transform: uppercase');
      out.push(`.${s.name} { ${decl.join('; ')}; }`);
    }
  }
  const accents = json.color.accents;
  if (accents) {
    out.push(...accents.comment.map((line, i, all) => {
      const open = i === 0 ? '/* ' : '   ';
      const close = i === all.length - 1 ? ' */' : '';
      return `${open}${line}${close}`;
    }));
    for (const preset of accents.presets) {
      for (const { id } of json.color.themes) {
        out.push(`[data-accent="${preset.id}"][data-theme="${id}"] {`);
        for (const [name, value] of Object.entries(preset.value[id])) {
          out.push(`  --${name}: ${value};`);
        }
        out.push('}');
      }
    }
  }
  return out.join('\n') + '\n';
}

const here = dirname(fileURLToPath(import.meta.url));
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const json = JSON.parse(readFileSync(join(here, 'tokens.json'), 'utf8'));
  const css = buildTokensCss(json);
  const target = join(here, 'tokens.css');
  if (process.argv.includes('--check')) {
    if (readFileSync(target, 'utf8') !== css) {
      console.error('design/tokens.css is out of date: node design/build-tokens.mjs');
      process.exit(1);
    }
  } else {
    writeFileSync(target, css);
  }
}
