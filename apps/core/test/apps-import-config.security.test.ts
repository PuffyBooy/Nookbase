import { afterEach, describe, expect, it } from 'vitest';
import { appImportConfigResponseSchema, appsResponseSchema, installedAppSchema } from '@hz/shared';
import { importFileName, normalizeFireflyImportConfig } from '../src/appstore/import-config.js';
import { APPS_ROOT } from '@hz/shared';
import { REPO_APP_TEMPLATES_DIR } from '../src/appstore/templates.js';
import { stepUp, type WsClient } from './agent-helpers.js';
import { appRequest, rpcsOf, withApps, type AppsSetup } from './apps-helpers.js';
import type { TestApp } from './helpers.js';

let t: TestApp | undefined;
const clients: WsClient[] = [];
afterEach(async () => {
  for (const c of clients.splice(0)) c.ws.terminate();
  await t?.app.close();
  t = undefined;
});

async function setup(): Promise<{ s: AppsSetup; id: string }> {
  const s = await withApps(clients, { templatesDir: REPO_APP_TEMPLATES_DIR });
  t = s.t;
  const res = await appRequest(s, 'POST', '/api/apps', {
    templateId: 'firefly-iii',
    serverId: s.serverId,
    appId: 'firefly',
    name: 'Firefly III',
    params: { FIREFLY_URL: 'http://100.64.0.1:8380' },
  });
  expect(res.statusCode, res.body).toBe(202);
  await s.idle();
  return { s, id: installedAppSchema.parse(res.json()).id };
}

const EB = JSON.stringify({
  version: 3,
  flow: 'eb',
  date_range: 'all',
  date_range_number: 30,
  date_range_unit: 'd',
  date_not_before: '2020-01-01',
  date_not_after: '',
  accounts: { 'abc-123': 1 },
});

describe('import configurations of an app (Firefly Data Importer)', () => {
  it('normalizes the date range and only takes importer configs', () => {
    const r = normalizeFireflyImportConfig(EB, '2026-12-01');
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.rangeFixed).toBe(true);
    expect(JSON.parse(r.json)).toMatchObject({
      date_range: 'partial',
      date_range_number: 90,
      date_range_unit: 'd',
      date_not_before: '2026-09-02',
      date_not_after: '',
      accounts: { 'abc-123': 1 },
    });
    const kept = normalizeFireflyImportConfig(
      JSON.stringify({
        version: 3,
        flow: 'eb',
        date_range: 'partial',
        date_range_number: 2,
        date_range_unit: 'w',
      }),
      '2026-12-01',
    );
    expect(kept.ok && kept.rangeFixed).toBe(false);
    for (const bad of [
      'not json',
      '[]',
      '"x"',
      JSON.stringify({ flow: 'eb' }),
      JSON.stringify({ version: 3, flow: 'file' }),
      JSON.stringify({ version: 3, flow: '../x' }),
    ]) {
      expect(normalizeFireflyImportConfig(bad, '2026-12-01').ok, bad).toBe(false);
    }
    // Too large a range per unit is reset to 90 days.
    const huge = normalizeFireflyImportConfig(
      JSON.stringify({
        version: 3,
        flow: 'eb',
        date_range: 'partial',
        date_range_number: 3650,
        date_range_unit: 'y',
      }),
      '2026-12-01',
    );
    expect(huge.ok && huge.rangeFixed).toBe(true);
    // Deep nesting: a 400, never a crash.
    const deep = `{"version":3,"flow":"eb","x":${'['.repeat(20_000)}${']'.repeat(20_000)}}`;
    expect(normalizeFireflyImportConfig(deep, '2026-12-01').ok).toBe(false);
    expect(importFileName('Bank Austria.json')).toBe('bank-austria.json');
    expect(importFileName('../../etc/passwd')).toBe('etc-passwd.json');
    expect(importFileName('.env')).toBe('env.json');
    expect(importFileName('Ärger Übung (1).JSON')).toBe('arger-ubung-1.json');
    expect(importFileName('!!!')).toBe('import.json');
  });

  it('needs step-up and writes one readable JSON into data/import', async () => {
    const { s, id } = await setup();
    const before = appsResponseSchema
      .parse((await appRequest(s, 'GET', '/api/apps')).json())
      .apps.find((a) => a.id === id);
    expect(before?.importConfigs).toEqual({ files: [] });
    const writes = rpcsOf(s, 'compose.write').length;

    const body = { name: 'Bank Austria.json', content: EB };
    const no = await appRequest(s, 'POST', `/api/apps/${id}/import-configs`, body);
    expect(no.statusCode).toBe(403);
    expect(rpcsOf(s, 'compose.write')).toHaveLength(writes);

    await stepUp(s.t, s.secret, s.cookie);
    const ok = await appRequest(s, 'POST', `/api/apps/${id}/import-configs`, body);
    expect(ok.statusCode, ok.body).toBe(200);
    const r = appImportConfigResponseSchema.parse(ok.json());
    expect(r.rangeFixed).toBe(true);
    expect(r.app.importConfigs?.files.map((f) => f.name)).toEqual(['bank-austria.json']);
    const call = rpcsOf(s, 'compose.write').at(-1)?.params as {
      dir: string;
      files: Record<string, string>;
      readable?: boolean;
    };
    expect(call.dir).toBe(`${APPS_ROOT}firefly/data/import`);
    expect(call.readable).toBe(true);
    expect(Object.keys(call.files)).toEqual(['bank-austria.json']);
    expect(JSON.parse(call.files['bank-austria.json'] ?? '{}').date_range).toBe('partial');

    // Same name again replaces, no second entry.
    const again = await appRequest(s, 'POST', `/api/apps/${id}/import-configs`, body);
    expect(again.statusCode).toBe(200);
    expect(appImportConfigResponseSchema.parse(again.json()).app.importConfigs?.files).toHaveLength(
      1,
    );
  });

  it('refuses bad content, extra fields and apps without import configs', async () => {
    const { s, id } = await setup();
    await stepUp(s.t, s.secret, s.cookie);
    const writes = rpcsOf(s, 'compose.write').length;
    for (const body of [
      { name: 'x.json', content: 'nope' },
      { name: 'x.json', content: JSON.stringify({ version: 3, flow: 'file' }) },
      { name: 'x.json', content: EB, dir: '/etc' },
      { name: '', content: EB },
      { name: 'x.json', content: 'x'.repeat(64 * 1024 + 1) },
    ]) {
      const res = await appRequest(s, 'POST', `/api/apps/${id}/import-configs`, body);
      expect(res.statusCode, JSON.stringify(body).slice(0, 80)).toBe(400);
    }
    expect(rpcsOf(s, 'compose.write')).toHaveLength(writes);
    expect(
      (
        await appRequest(
          s,
          'POST',
          `/api/apps/${id.slice(0, -1)}${id.endsWith('x') ? 'y' : 'x'}/import-configs`,
          { name: 'x', content: EB },
        )
      ).statusCode,
    ).toBe(404);
  });
});
