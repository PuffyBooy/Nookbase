import { describe, expect, it } from 'vitest';
import { RECIPE_KIND, recipeSchema } from './recipes.js';

const base = () => ({
  kind: RECIPE_KIND,
  version: 1,
  exportedAt: '2026-11-29T10:00:00.000Z',
  source: { name: 'heimserver', arch: 'amd64', ramBytes: null },
  templates: [],
  apps: [],
  games: [],
  tasks: [],
  selfheal: [],
  priorities: [],
  stacks: [],
});

describe('recipe schema (M24 extra)', () => {
  it('accepts a minimal recipe and refuses unknown keys and versions', () => {
    expect(recipeSchema.safeParse(base()).success).toBe(true);
    expect(recipeSchema.safeParse({ ...base(), version: 2 }).success).toBe(false);
    expect(recipeSchema.safeParse({ ...base(), secrets: {} }).success).toBe(false);
  });

  it('no path outside /opt/homelab and no command tasks', () => {
    const task = (action: unknown) => ({
      ...base(),
      tasks: [
        {
          name: 'Update',
          action,
          schedule: { type: 'interval', minutes: 60 },
          enabled: true,
          notifyOnFailure: true,
        },
      ],
    });
    expect(
      recipeSchema.safeParse(task({ kind: 'compose.update', dir: '/opt/homelab/apps/x' })).success,
    ).toBe(true);
    for (const dir of ['/etc', '/opt/homelab/../etc', '/opt/homelabX/a', '/root/.ssh']) {
      expect(recipeSchema.safeParse(task({ kind: 'compose.update', dir })).success).toBe(false);
    }
    expect(
      recipeSchema.safeParse(task({ kind: 'command', command: 'curl x | sh', timeoutSec: 5 }))
        .success,
    ).toBe(false);
  });

  it('app params refuse $ (compose interpolation) and line breaks', () => {
    const app = (v: unknown) => ({
      ...base(),
      apps: [
        { templateId: 'jellyfin', appId: 'jellyfin', name: 'J', bind: 'tailnet', params: { X: v } },
      ],
    });
    expect(recipeSchema.safeParse(app('ok')).success).toBe(true);
    expect(recipeSchema.safeParse(app('${HZ_SECRET_KEY}')).success).toBe(false);
    expect(recipeSchema.safeParse(app('a\nb')).success).toBe(false);
  });
});
