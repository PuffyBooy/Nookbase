import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

describe('share page (M24 wish list)', () => {
  it('has no HTML sink: friend text is always set as text', () => {
    for (const f of ['main.ts', 'dom.ts']) {
      const src = readFileSync(fileURLToPath(new URL(`../ui/src/${f}`, import.meta.url)), 'utf8');
      expect(src, f).not.toMatch(
        /innerHTML|outerHTML|insertAdjacentHTML|document\.write|DOMParser/,
      );
    }
  });
});
