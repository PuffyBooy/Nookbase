import { afterEach, beforeAll, afterAll, describe, expect, it } from 'vitest';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import {
  recipeExportResponseSchema,
  recipePreviewSchema,
  recipeSchema,
  type Recipe,
} from '@hz/shared';
import { stepUp, type WsClient } from './agent-helpers.js';
import { APP_FIXTURES, customTemplate, SAFE_CUSTOM_COMPOSE } from './apps-helpers.js';
import { gameRequest, type GameSetup } from './games-helpers.js';
import type { TestApp } from './helpers.js';
import { withTwoServers, type MigrateSetup } from './migrate-helpers.js';

let t: TestApp | undefined;
const clients: WsClient[] = [];
let prevDir: string | undefined;
beforeAll(() => {
  prevDir = process.env.HZ_APP_TEMPLATES_DIR;
  process.env.HZ_APP_TEMPLATES_DIR = APP_FIXTURES;
});
afterAll(() => {
  if (prevDir === undefined) delete process.env.HZ_APP_TEMPLATES_DIR;
  else process.env.HZ_APP_TEMPLATES_DIR = prevDir;
});
afterEach(async () => {
  for (const c of clients.splice(0)) c.ws.terminate();
  await t?.app.close();
  t = undefined;
});

async function setup(): Promise<MigrateSetup> {
  const m = await withTwoServers(clients, {}, { modules: { apps: true, tasks: true } });
  t = m.s.t;
  return m;
}

async function exportRecipe(s: GameSetup): Promise<{ yaml: string; recipe: Recipe }> {
  const res = await gameRequest(s, 'GET', `/api/servers/${s.serverId}/recipe`);
  expect(res.statusCode, res.body).toBe(200);
  const out = recipeExportResponseSchema.parse(res.json());
  return { yaml: out.yaml, recipe: recipeSchema.parse(parseYaml(out.yaml)) };
}

describe('Server-Rezept (M24 extra)', () => {
  it('acceptance: export has no secret and creates the same apps and games on a second server', async () => {
    const m = await setup();
    const s = m.s;
    const tpl = await gameRequest(
      s,
      'POST',
      '/api/apps/templates',
      customTemplate(SAFE_CUSTOM_COMPOSE),
    );
    expect(tpl.statusCode, tpl.body).toBe(201);
    for (const body of [
      {
        templateId: 'vaultwarden',
        serverId: s.serverId,
        appId: 'vault',
        name: 'Vaultwarden Familie',
      },
      { templateId: 'meine-app', serverId: s.serverId, appId: 'meine', name: 'Meine App' },
    ]) {
      const r = await gameRequest(s, 'POST', '/api/apps', body);
      expect(r.statusCode, r.body).toBe(202);
    }
    await s.t.app.hzCore.features.apps.idle();
    const task = await gameRequest(s, 'POST', '/api/tasks', {
      serverId: s.serverId,
      name: 'Aufräumen',
      action: { kind: 'system.cleanup' },
      schedule: { type: 'interval', minutes: 60 },
    });
    expect(task.statusCode, task.body).toBe(201);

    const { yaml, recipe } = await exportRecipe(s);
    expect(recipe.apps.map((a) => a.appId).sort()).toEqual(['meine', 'vault']);
    expect(recipe.templates.map((x) => x.meta.id)).toEqual(['meine-app']);
    expect(recipe.games.map((g) => g.name)).toEqual([
      m.s.t.app.hzCore.games.summary(m.gameId)?.name,
    ]);
    expect(recipe.tasks.map((x) => x.name)).toEqual(['Aufräumen']);
    // No secret: neither the generated app passwords nor the game's RCON password.
    await stepUp(s.t, s.secret, s.cookie);
    const apps = s.t.app.hzCore.features.apps.service.list();
    for (const a of apps) {
      const secrets = await gameRequest(s, 'GET', `/api/apps/${a.id}/secrets`);
      expect(secrets.statusCode, secrets.body).toBe(200);
      for (const v of Object.values(secrets.json<{ values: Record<string, string> }>().values)) {
        expect(yaml).not.toContain(v);
      }
    }
    const rcon = await gameRequest(s, 'GET', `/api/games/${m.gameId}/rcon-password`);
    const pw = rcon.json<{ password?: string }>().password;
    if (pw) expect(yaml).not.toContain(pw);
    expect(yaml).not.toMatch(/PASSWORD|ADMIN_TOKEN/);

    // Preview on the second server, then every step through its route.
    const pre = await gameRequest(s, 'POST', '/api/recipes/preview', {
      serverId: m.target.serverId,
      yaml,
    });
    expect(pre.statusCode, pre.body).toBe(200);
    const preview = recipePreviewSchema.parse(pre.json());
    expect(preview.steps.map((x) => x.kind)).toEqual(['template', 'app', 'app', 'game', 'task']);
    expect(preview.ramNeedMb).toBeGreaterThan(0);
    expect(preview.steps.find((x) => x.kind === 'template')?.notes[0]).toBe(
      'Gibt es schon, wird übersprungen.',
    );
    for (const step of preview.steps) {
      const r = await gameRequest(s, 'POST', '/api/recipes/apply', {
        serverId: m.target.serverId,
        yaml,
        step: step.index,
      });
      expect(r.statusCode, `${step.title}: ${r.body}`).toBe(200);
    }
    await s.t.app.hzCore.features.apps.idle();
    await s.t.app.hzCore.games.idle();
    const onTarget = s.t.app.hzCore.features.apps.service
      .list()
      .filter((a) => a.serverId === m.target.serverId)
      .map((a) => a.appId)
      .sort();
    expect(onTarget).toEqual(['meine', 'vault']);
    const games = s.t.app.hzCore.games.list().filter((g) => g.serverId === m.target.serverId);
    expect(games.map((g) => g.name)).toEqual(recipe.games.map((g) => g.name));
    // The passwords on the second server are new ones.
    const vaultTarget = s.t.app.hzCore.features.apps.service
      .list()
      .find((a) => a.serverId === m.target.serverId && a.appId === 'vault');
    const vaultSource = apps.find((a) => a.appId === 'vault');
    await stepUp(s.t, s.secret, s.cookie);
    const a1 = (await gameRequest(s, 'GET', `/api/apps/${vaultSource?.id ?? ''}/secrets`)).json<{
      values: Record<string, string>;
    }>().values;
    const a2 = (await gameRequest(s, 'GET', `/api/apps/${vaultTarget?.id ?? ''}/secrets`)).json<{
      values: Record<string, string>;
    }>().values;
    expect(Object.keys(a1).length).toBeGreaterThan(0);
    for (const k of Object.keys(a1)) {
      expect(a2[k]).toBeDefined();
      expect(a2[k]).not.toBe(a1[k]);
    }
  });

  it('import accepts only the schema: no aliases, no paths outside /opt/homelab, compose through the M21 check', async () => {
    const m = await setup();
    const s = m.s;
    const { recipe } = await exportRecipe(s);
    const target = m.target.serverId;
    const preview = (yaml: string) =>
      gameRequest(s, 'POST', '/api/recipes/preview', { serverId: target, yaml });

    // YAML aliases (billion laughs) are refused.
    const bomb = 'a: &a ["x","x"]\nb: &b [*a,*a]\nc: [*b,*b]\n';
    expect((await preview(bomb)).statusCode).toBe(400);
    // Prototype keys and unknown keys are refused.
    expect((await preview(`__proto__:\n  admin: true\n${stringifyYaml(recipe)}`)).statusCode).toBe(
      400,
    );
    expect((await preview(stringifyYaml({ ...recipe, extra: 1 }))).statusCode).toBe(400);
    // A task path outside /opt/homelab.
    const evilTask = {
      ...recipe,
      tasks: [
        {
          name: 'Böse',
          action: { kind: 'compose.update', dir: '/etc/cron.d' },
          schedule: { type: 'interval', minutes: 60 },
          enabled: true,
          notifyOnFailure: true,
        },
      ],
    };
    expect((await preview(stringifyYaml(evilTask))).statusCode).toBe(400);
    // Another version.
    const v2 = await preview(stringifyYaml({ ...recipe, version: 2 }));
    expect(v2.statusCode).toBe(400);
    expect(v2.json<{ message?: string }>().message).toBe(
      'Rezept-Version 2 wird nicht unterstützt.',
    );

    // An own template with a host mount: the step goes through POST /api/apps/templates and fails there.
    const evilCompose = `services:\n  web:\n    image: nginx:1.27\n    volumes:\n      - /etc:/host-etc\n`;
    const withTpl = {
      ...recipe,
      games: [],
      tasks: [],
      templates: [customTemplate(evilCompose, { id: 'boese-app', name: 'Böse' })],
    };
    const yaml = stringifyYaml(withTpl);
    const pre = recipePreviewSchema.parse((await preview(yaml)).json());
    expect(pre.steps[0]?.kind).toBe('template');
    const r = await gameRequest(s, 'POST', '/api/recipes/apply', {
      serverId: target,
      yaml,
      step: 0,
    });
    expect(r.statusCode).toBe(400);
    expect(s.t.app.hzCore.features.apps.service.template('boese-app')).toBeNull();
  });
});
