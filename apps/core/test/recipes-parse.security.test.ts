import { describe, expect, it } from 'vitest';
import { stringify as stringifyYaml } from 'yaml';
import { RECIPE_KIND } from '@hz/shared';
import { exportCompose, parseRecipe } from '../src/recipes/index.js';

const base = () => ({
  kind: RECIPE_KIND,
  version: 1,
  exportedAt: '2026-11-29T10:00:00.000Z',
  source: { name: 'heim', arch: 'amd64', ramBytes: 8 * 1024 ** 3 },
  templates: [],
  apps: [],
  games: [],
  tasks: [],
  selfheal: [],
  priorities: [],
  stacks: [],
});

const status = (fn: () => unknown): number | null => {
  try {
    fn();
    return null;
  } catch (err) {
    return (err as { status?: number }).status ?? -1;
  }
};

describe('recipe YAML parser (M24 extra)', () => {
  it('accepts a plain recipe', () => {
    expect(parseRecipe(stringifyYaml(base())).kind).toBe(RECIPE_KIND);
  });

  it('refuses any YAML tag, alias or warning', () => {
    const plain = stringifyYaml(base());
    for (const text of [
      plain.replace('version: 1', 'version: !!int 1'),
      plain.replace('stacks: []', 'stacks: !!seq []'),
      `--- !custom\n${plain}`,
      plain.replace('stacks: []', 'stacks: &s []\nx: *s'),
      `%FOO bar\n---\n${plain}`,
    ]) {
      expect(
        status(() => parseRecipe(text)),
        text,
      ).toBe(400);
    }
  });
});

describe('own app templates in the export (M24 extra)', () => {
  it('blanks literal secret values and keeps ${VAR} references', () => {
    const token = 'ghp_' + 'a'.repeat(36);
    const compose = [
      'services:',
      '  web:',
      '    image: nginx:1.27',
      '    environment:',
      '      DB_PASSWORD: hunter2-literal',
      '      ADMIN_TOKEN: ${ADMIN_TOKEN}',
      '      API_KEY: "${API_KEY}"',
      `      UPSTREAM: ${token}`,
      '      TZ: Europe/Vienna',
      '      - SECRET_KEY=plain-secret-value',
    ].join('\n');
    const out = exportCompose(compose);
    expect(out).not.toContain('hunter2-literal');
    expect(out).not.toContain('plain-secret-value');
    expect(out).not.toContain(token);
    expect(out).not.toContain('__HZ_SECRET__');
    expect(out).toContain('ADMIN_TOKEN: ${ADMIN_TOKEN}');
    expect(out).toContain('API_KEY: "${API_KEY}"');
    expect(out).toContain('TZ: Europe/Vienna');
    expect(out).toContain('DB_PASSWORD:');
  });
});
