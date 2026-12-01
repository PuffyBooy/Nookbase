import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { appearanceResponseSchema, authStateSchema } from '@hz/shared';
import { openDatabase } from '../src/db/index.js';
import { readSetting } from '../src/db/settings.js';
import { APPEARANCE_SETTING } from '../src/appearance/service.js';
import { authHeaders, completeSetup, makeApp, type TestApp } from './helpers.js';
import { pngBytes } from './appearance-helpers.js';

let t: TestApp | undefined;
afterEach(async () => {
  await t?.app.close();
  t = undefined;
});

async function getAppearance(app: TestApp, cookie: string) {
  const res = await app.app.inject({
    method: 'GET',
    url: '/api/settings/appearance',
    headers: authHeaders(cookie),
  });
  expect(res.statusCode).toBe(200);
  return appearanceResponseSchema.parse(res.json());
}

describe('M42 appearance', () => {
  it('starts in English with defaults and a pending wizard', async () => {
    t = await makeApp();
    const { cookie } = await completeSetup(t);
    expect(await getAppearance(t, cookie)).toEqual({
      instanceName: null,
      accent: 'amber',
      theme: null,
      language: 'en',
      startLayout: 'standard',
      wizard: 'pending',
      logoVersion: null,
    });
  });

  it('honours HZ_DEFAULT_LANGUAGE until a language is stored', async () => {
    t = await makeApp({ env: { HZ_DEFAULT_LANGUAGE: 'de' } });
    const pub = await t.app.inject({ method: 'GET', url: '/api/auth/state' });
    expect(authStateSchema.parse(pub.json()).ui?.language).toBe('de');
    const { cookie } = await completeSetup(t);
    expect((await getAppearance(t, cookie)).language).toBe('de');
    await t.app.inject({
      method: 'PUT',
      url: '/api/settings/appearance',
      headers: authHeaders(cookie),
      payload: { language: 'en' },
    });
    expect((await getAppearance(t, cookie)).language).toBe('en');
  });

  it('saves the wizard choices and shows them in the auth state', async () => {
    t = await makeApp();
    const { cookie } = await completeSetup(t);
    const res = await t.app.inject({
      method: 'PUT',
      url: '/api/settings/appearance',
      headers: authHeaders(cookie),
      payload: {
        instanceName: '  Lab Süd  ',
        accent: 'violet',
        theme: 'light',
        language: 'de',
        startLayout: 'games',
        wizard: 'done',
      },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ instanceName: 'Lab Süd', accent: 'violet', wizard: 'done' });
    const state = authStateSchema.parse(
      (
        await t.app.inject({
          method: 'GET',
          url: '/api/auth/state',
          headers: authHeaders(cookie),
        })
      ).json(),
    );
    expect(state.ui).toEqual({ language: 'de', accent: 'violet', theme: 'light' });
    expect(state.appearance?.startLayout).toBe('games');
  });

  it('stores, serves and removes a PNG logo', async () => {
    t = await makeApp();
    const { cookie } = await completeSetup(t);
    const png = pngBytes(64, 64, 100);
    const up = await t.app.inject({
      method: 'PUT',
      url: '/api/settings/appearance/logo',
      headers: { ...authHeaders(cookie), 'content-type': 'image/png' },
      payload: png,
    });
    expect(up.statusCode).toBe(200);
    expect(appearanceResponseSchema.parse(up.json()).logoVersion).not.toBeNull();
    const get = await t.app.inject({
      method: 'GET',
      url: '/api/settings/appearance/logo',
      headers: authHeaders(cookie),
    });
    expect(get.statusCode).toBe(200);
    expect(get.headers['content-type']).toBe('image/png');
    expect(get.headers['x-content-type-options']).toBe('nosniff');
    expect(get.headers['cache-control']).toBe('no-store');
    expect(String(get.headers['content-security-policy'])).toContain('sandbox');
    expect(get.rawPayload.equals(png)).toBe(true);
    const del = await t.app.inject({
      method: 'DELETE',
      url: '/api/settings/appearance/logo',
      headers: authHeaders(cookie),
    });
    expect(appearanceResponseSchema.parse(del.json()).logoVersion).toBeNull();
    const gone = await t.app.inject({
      method: 'GET',
      url: '/api/settings/appearance/logo',
      headers: authHeaders(cookie),
    });
    expect(gone.statusCode).toBe(404);
  });
});

describe('M42 existing installations keep German', () => {
  it('stores de and wizard done once when the admin existed before M42', async () => {
    const file = join(mkdtempSync(join(tmpdir(), 'hz-appearance-')), 'hz.sqlite');
    const db = openDatabase(file);
    t = await makeApp({ db });
    const { cookie } = await completeSetup(t);
    await t.app.close();
    // Simulate a pre-M42 database: no appearance rows at all.
    const raw = openDatabase(file);
    raw.sqlite.prepare("DELETE FROM settings WHERE key LIKE 'appearance%'").run();
    t = await makeApp({ db: raw });
    const a = await getAppearance(t, cookie);
    expect(a.language).toBe('de');
    expect(a.wizard).toBe('done');
  });

  it('does not flip a new English installation to German after a restart', async () => {
    const file = join(mkdtempSync(join(tmpdir(), 'hz-appearance-')), 'hz.sqlite');
    t = await makeApp({ db: openDatabase(file) });
    const { cookie } = await completeSetup(t);
    await t.app.close();
    t = await makeApp({ db: openDatabase(file) });
    const a = await getAppearance(t, cookie);
    expect(a.language).toBe('en');
    expect(a.wizard).toBe('pending');
    // Pinned when the admin was created: a later env change cannot flip them.
    expect(readSetting(t.db.db, APPEARANCE_SETTING)).toEqual({
      language: 'en',
      wizard: 'pending',
    });
  });

  it('keeps the stored language and wizard state when the env changes later', async () => {
    const file = join(mkdtempSync(join(tmpdir(), 'hz-appearance-')), 'hz.sqlite');
    t = await makeApp({ db: openDatabase(file) });
    const { cookie } = await completeSetup(t);
    await t.app.close();
    t = await makeApp({
      db: openDatabase(file),
      env: { HZ_DEFAULT_LANGUAGE: 'de', HZ_SETUP_WIZARD: '0' },
    });
    const a = await getAppearance(t, cookie);
    expect(a.language).toBe('en');
    expect(a.wizard).toBe('pending');
  });
});

describe('M42 HZ_SETUP_WIZARD', () => {
  it('0 marks the wizard of a new installation as skipped', async () => {
    t = await makeApp({ env: { HZ_SETUP_WIZARD: '0' } });
    const { cookie } = await completeSetup(t);
    expect((await getAppearance(t, cookie)).wizard).toBe('skipped');
  });
});
