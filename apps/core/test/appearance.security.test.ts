import { afterEach, describe, expect, it } from 'vitest';
import { checkLogo, instanceNameSchema, LOGO_MAX_BYTES, sniffLogo } from '@hz/shared';
import { authHeaders, completeSetup, makeApp, SAME_ORIGIN, type TestApp } from './helpers.js';
import { pngBytes, SVG_WITH_SCRIPT, webpVp8xBytes } from './appearance-helpers.js';

let t: TestApp | undefined;
afterEach(async () => {
  await t?.app.close();
  t = undefined;
});

function putLogo(app: TestApp, cookie: string, type: string, payload: Buffer) {
  return app.app.inject({
    method: 'PUT',
    url: '/api/settings/appearance/logo',
    headers: { ...authHeaders(cookie), 'content-type': type },
    payload,
  });
}

describe('M42 appearance security', () => {
  it('needs an admin session for every appearance route', async () => {
    t = await makeApp();
    await completeSetup(t);
    for (const [method, url] of [
      ['GET', '/api/settings/appearance'],
      ['PUT', '/api/settings/appearance'],
      ['GET', '/api/settings/appearance/logo'],
      ['PUT', '/api/settings/appearance/logo'],
      ['DELETE', '/api/settings/appearance/logo'],
    ] as const) {
      const res = await t.app.inject({
        method,
        url,
        headers: SAME_ORIGIN,
        ...(method === 'PUT' ? { payload: { language: 'de' } } : {}),
      });
      expect(res.statusCode, `${method} ${url}`).toBe(401);
    }
  });

  it('the public auth state carries only language, accent and theme', async () => {
    t = await makeApp();
    const { cookie } = await completeSetup(t);
    await t.app.inject({
      method: 'PUT',
      url: '/api/settings/appearance',
      headers: authHeaders(cookie),
      payload: { instanceName: 'Private Lab' },
    });
    const res = await t.app.inject({ method: 'GET', url: '/api/auth/state' });
    expect(res.body).not.toContain('Private Lab');
    expect(Object.keys(res.json<{ ui: object }>().ui).sort()).toEqual([
      'accent',
      'language',
      'theme',
    ]);
  });

  it('refuses names that could carry markup or script', async () => {
    t = await makeApp();
    const { cookie } = await completeSetup(t);
    for (const name of [
      '<script>alert(1)</script>',
      '<img src=x onerror=alert(1)>',
      '"onmouseover="x',
      'a\u0000b',
      'line\nbreak',
      'javascript:alert(1)',
      ' ',
      'x'.repeat(41),
    ]) {
      const res = await t.app.inject({
        method: 'PUT',
        url: '/api/settings/appearance',
        headers: authHeaders(cookie),
        payload: { instanceName: name },
      });
      expect(res.statusCode, name).toBe(400);
      // The refusal never echoes the input.
      expect(res.body).not.toContain('alert');
    }
    expect(instanceNameSchema.safeParse("Anna's Lab (2) & Co.").success).toBe(true);
  });

  it('refuses unknown accents, themes, languages and extra fields', async () => {
    t = await makeApp();
    const { cookie } = await completeSetup(t);
    for (const payload of [
      { accent: '#ff0000' },
      { accent: 'red; background: url(x)' },
      { theme: 'neon' },
      { language: 'fr' },
      { startLayout: 'custom' },
      { css: 'body{}' },
      {},
    ]) {
      const res = await t.app.inject({
        method: 'PUT',
        url: '/api/settings/appearance',
        headers: authHeaders(cookie),
        payload,
      });
      expect(res.statusCode, JSON.stringify(payload)).toBe(400);
    }
  });

  it('refuses SVG (scripts), HTML, mismatched and oversized logos', async () => {
    t = await makeApp();
    const { cookie } = await completeSetup(t);
    expect((await putLogo(t, cookie, 'image/svg+xml', SVG_WITH_SCRIPT)).statusCode).toBe(415);
    expect((await putLogo(t, cookie, 'text/html', Buffer.from('<html>'))).statusCode).toBe(415);
    // SVG bytes declared as PNG: the magic bytes decide.
    expect((await putLogo(t, cookie, 'image/png', SVG_WITH_SCRIPT)).statusCode).toBe(400);
    // A WebP declared as PNG.
    expect((await putLogo(t, cookie, 'image/png', webpVp8xBytes(32, 32))).statusCode).toBe(400);
    // Too many pixels.
    expect((await putLogo(t, cookie, 'image/png', pngBytes(4096, 64))).statusCode).toBe(400);
    // Too many bytes.
    const big = pngBytes(64, 64, LOGO_MAX_BYTES);
    expect((await putLogo(t, cookie, 'image/png', big)).statusCode).toBe(413);
    // Nothing was stored.
    const get = await t.app.inject({
      method: 'GET',
      url: '/api/settings/appearance/logo',
      headers: authHeaders(cookie),
    });
    expect(get.statusCode).toBe(404);
    // A valid WebP passes.
    expect((await putLogo(t, cookie, 'image/webp', webpVp8xBytes(32, 32))).statusCode).toBe(200);
  });

  it('sniffLogo only accepts real PNG and WebP headers', () => {
    expect(sniffLogo(pngBytes(10, 20))).toEqual({ mime: 'image/png', width: 10, height: 20 });
    expect(sniffLogo(webpVp8xBytes(5, 7))).toEqual({ mime: 'image/webp', width: 5, height: 7 });
    expect(sniffLogo(SVG_WITH_SCRIPT)).toBeNull();
    expect(sniffLogo(pngBytes(10, 20).subarray(0, 20))).toBeNull();
    expect(checkLogo(pngBytes(0, 10), 'image/png')).toEqual({
      ok: false,
      reason: 'too_big_image',
    });
    expect(checkLogo(pngBytes(10, 10), 'image/png; charset=binary').ok).toBe(true);
  });
});
