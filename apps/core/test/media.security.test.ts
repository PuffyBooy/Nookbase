import { afterEach, describe, expect, it } from 'vitest';
import { mediaHostAllowed, sniffImage } from '../src/media/service.js';
import { authHeaders, completeSetup, makeApp, SAME_ORIGIN, type TestApp } from './helpers.js';
import { pngBytes, SVG_WITH_SCRIPT } from './appearance-helpers.js';

let t: TestApp | undefined;
afterEach(async () => {
  await t?.app.close();
  t = undefined;
});

const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10]);

function steamDetails(appId: number): unknown {
  return {
    [String(appId)]: {
      success: true,
      data: {
        header_image: `https://shared.akamai.steamstatic.com/a/${appId}/header.jpg`,
        screenshots: [
          { path_full: `https://shared.akamai.steamstatic.com/a/${appId}/s0.jpg` },
          { path_full: 'https://evil.example/s1.jpg' },
        ],
      },
    },
  };
}

function fakeFetch(calls: string[], body: (url: string) => Response) {
  return (url: string): Promise<Response> => {
    calls.push(url);
    return Promise.resolve(body(url));
  };
}

async function setup(fetchFn: (url: string) => Promise<Response>): Promise<string> {
  t = await makeApp({ mediaFetch: fetchFn });
  const { cookie } = await completeSetup(t);
  const on = await t.app.inject({
    method: 'PUT',
    url: '/api/settings/media',
    headers: authHeaders(cookie),
    payload: { online: true },
  });
  expect(on.statusCode).toBe(200);
  return cookie;
}

describe('store pictures', () => {
  it('needs an admin session', async () => {
    t = await makeApp();
    await completeSetup(t);
    for (const url of ['/api/media/game/valheim/cover', '/api/settings/media']) {
      const res = await t.app.inject({ method: 'GET', url, headers: SAME_ORIGIN });
      expect(res.statusCode, url).toBe(401);
    }
  });

  it('is off in tests by default and then never asks the network', async () => {
    const calls: string[] = [];
    t = await makeApp({ mediaFetch: fakeFetch(calls, () => new Response(JPEG)) });
    const { cookie } = await completeSetup(t);
    const res = await t.app.inject({
      method: 'GET',
      url: '/api/media/game/valheim/cover',
      headers: authHeaders(cookie),
    });
    expect(res.statusCode).toBe(404);
    expect(calls).toEqual([]);
  });

  it('loads Steam art for a template, caches it and keeps only allowed hosts', async () => {
    const calls: string[] = [];
    const cookie = await setup(
      fakeFetch(calls, (url) =>
        url.startsWith('https://store.steampowered.com/')
          ? Response.json(steamDetails(892970))
          : new Response(JPEG),
      ),
    );
    const get = (variant: string) =>
      (t as TestApp).app.inject({
        method: 'GET',
        url: `/api/media/game/valheim/${variant}`,
        headers: authHeaders(cookie),
      });
    const cover = await get('cover');
    expect(cover.statusCode).toBe(200);
    expect(cover.headers['content-type']).toBe('image/jpeg');
    expect(cover.headers['content-security-policy']).toContain('sandbox');
    expect((await get('hero')).statusCode).toBe(200);
    // The second screenshot points to a foreign host: never loaded.
    expect((await get('shot-0')).statusCode).toBe(404);
    expect((await get('cover')).statusCode).toBe(200);
    expect(calls.filter((c) => c.includes('appdetails'))).toHaveLength(1);
    expect(calls.filter((c) => c.endsWith('header.jpg'))).toHaveLength(1);
    expect(calls.some((c) => c.includes('evil.example'))).toBe(false);
  });

  it('refuses SVG and other non-pictures, foreign redirects and unknown ids', async () => {
    const calls: string[] = [];
    const cookie = await setup(
      fakeFetch(calls, (url) =>
        url.includes('/jellyfin.png')
          ? new Response(SVG_WITH_SCRIPT)
          : url.includes('/plex.png')
            ? new Response(null, { status: 302, headers: { location: 'http://127.0.0.1/x.png' } })
            : new Response(pngBytes(8, 8)),
      ),
    );
    const get = (url: string) =>
      (t as TestApp).app.inject({ method: 'GET', url, headers: authHeaders(cookie) });
    expect((await get('/api/media/app/jellyfin/icon')).statusCode).toBe(404);
    expect((await get('/api/media/app/plex/icon')).statusCode).toBe(404);
    expect((await get('/api/media/app/grafana/icon')).statusCode).toBe(200);
    expect((await get('/api/media/game/minecraft-java/cover')).statusCode).toBe(404);
    expect((await get('/api/media/game/..%2f..%2fetc/cover')).statusCode).toBe(400);
    expect((await get('/api/media/app/grafana/hero')).statusCode).toBe(404);
    expect(calls.some((c) => c.includes('127.0.0.1'))).toBe(false);
    expect(calls.every((c) => c.startsWith('https://'))).toBe(true);
  });

  it('host and type checks', () => {
    expect(mediaHostAllowed('https://shared.akamai.steamstatic.com/x.jpg')).toBe(true);
    expect(mediaHostAllowed('https://steamstatic.com.evil.example/x.jpg')).toBe(false);
    expect(mediaHostAllowed('http://cdn.jsdelivr.net/x.png')).toBe(false);
    expect(mediaHostAllowed('https://cdn.jsdelivr.net:8443/x.png')).toBe(false);
    expect(sniffImage(JPEG)).toBe('image/jpeg');
    expect(sniffImage(SVG_WITH_SCRIPT)).toBeNull();
  });
});
