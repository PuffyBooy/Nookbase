import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { API_ROUTES, findRoute } from '../src/proxy.js';
import { LIMITS } from '../src/server.js';
import { loadUi } from '../src/static.js';
import { freshIp, makeUiDir, raw, shareHeaders, SHARE_TOKEN, startHarness } from './helpers.js';
import type { Harness } from './helpers.js';

/*
 * M39 Teil 2 through the public gateway: invitation routes and the guest door page. Of
 * the door, only the guest page and its two API calls pass; they take no game key and no
 * PIN, have their own strict budget per IP, and answers are checked strictly.
 */

const doorState = {
  state: 'ready',
  expiresAt: '2026-12-01T10:00:00.000Z',
  windowUntil: null,
  openedAt: null,
};

let h: Harness;
beforeAll(async () => {
  h = await startHarness();
});
afterAll(() => h.close());
/** M44: accepting makes an account and answers with its session. */
const accepted = { token: 'N'.repeat(43), expiresAt: '2026-12-31T00:00:00.000Z' };

beforeEach(() => {
  h.setCore((req) =>
    req.url.startsWith('/api/share-gateway/door')
      ? { body: doorState }
      : req.url.startsWith('/api/share-gateway/invite/accept')
        ? { body: accepted }
        : {
            body: {
              kind: 'game',
              label: 'Lena',
              target: 'survival',
              perms: ['power'],
              expiresAt: '2026-12-01T10:00:00.000Z',
              access: '30d',
              roleId: null,
              role: null,
            },
          },
  );
});

const ip = () => ({ 'x-forwarded-for': freshIp() });

describe('routes', () => {
  it('only the guest page and its two calls of the door pass the gateway', () => {
    expect(
      API_ROUTES.filter((r) => r.name.startsWith('door')).map((r) => `${r.method} ${r.name}`),
    ).toEqual(['GET door', 'POST door/open']);
    expect(
      API_ROUTES.filter((r) => r.token).map((r) => `${r.method} ${r.name}:${r.token}`),
    ).toEqual([
      // M44: the account login (accounts.security.test.ts)
      'POST account/login:none',
      'GET invite:invite',
      'POST invite/accept:invite',
      'GET door:door',
      'POST door/open:door',
    ]);
    expect(findRoute('POST', '/s/api/friend/invite')?.friend).toBe(true);
    for (const p of ['/s/api/door/images', '/s/api/door/events', '/s/api/door/camera']) {
      expect(findRoute('GET', p)).toBeUndefined();
    }
    expect(findRoute('POST', '/s/api/friend/print')).toBeUndefined();
  });

  it.each(['/s/api/door/images', '/s/api/door/settings', '/s/api/door/events'])(
    'GET %s -> 404, core not called',
    async (p) => {
      const before = h.coreRequests.length;
      const r = await raw(h.url, p, { headers: shareHeaders(ip()) });
      expect(r.status).toBe(404);
      expect(h.coreRequests.length).toBe(before);
    },
  );

  it('door and invite calls take no game key and no PIN', async () => {
    const before = h.coreRequests.length;
    for (const p of ['/s/api/door', '/s/api/invite']) {
      const g = await raw(h.url, p, {
        headers: shareHeaders({ ...ip(), 'x-share-game': 'Grant_key-0001' }),
      });
      expect(g.status, p).toBe(400);
      const pin = await raw(h.url, p, {
        headers: shareHeaders({ ...ip(), 'x-share-pin': '1234' }),
      });
      expect(pin.status, p).toBe(400);
    }
    expect(h.coreRequests.length).toBe(before);
  });

  it('door/open: only { confirm: true } reaches the core', async () => {
    const before = h.coreRequests.length;
    for (const body of [{}, { confirm: false }, { confirm: true, entity: 'lock.x' }]) {
      const r = await raw(h.url, '/s/api/door/open', {
        method: 'POST',
        headers: shareHeaders({ ...ip(), 'content-type': 'application/json' }),
        body: JSON.stringify(body),
      });
      expect(r.status, JSON.stringify(body)).toBe(400);
    }
    expect(h.coreRequests.length).toBe(before);
    const ok = await raw(h.url, '/s/api/door/open', {
      method: 'POST',
      headers: shareHeaders({ ...ip(), 'content-type': 'application/json' }),
      body: JSON.stringify({ confirm: true }),
    });
    expect(ok.status).toBe(200);
    expect(h.coreRequests.at(-1)?.url).toBe('/api/share-gateway/door/open');
    expect(h.coreRequests.at(-1)?.headers['x-share-token']).toBe(SHARE_TOKEN);
  });

  it('a door answer with anything more is refused (502)', async () => {
    h.setCore(() => ({ body: { ...doorState, imageId: '1700000000000-abcdefghijklmnop' } }));
    const r = await raw(h.url, '/s/api/door', { headers: shareHeaders(ip()) });
    expect(r.status).toBe(502);
    expect(r.body).not.toContain('abcdefghijklmnop');
  });

  it('the door budget per IP is strict', async () => {
    const addr = freshIp();
    const codes: number[] = [];
    for (let i = 0; i <= LIMITS.door; i++) {
      codes.push(
        (await raw(h.url, '/s/api/door', { headers: shareHeaders({ 'x-forwarded-for': addr }) }))
          .status,
      );
    }
    expect(codes.slice(0, LIMITS.door).every((c) => c === 200)).toBe(true);
    expect(codes.at(-1)).toBe(429);
  });

  it('invite/accept: strict name, the new token passes as it is', async () => {
    const bad = await raw(h.url, '/s/api/invite/accept', {
      method: 'POST',
      headers: shareHeaders({ ...ip(), 'content-type': 'application/json' }),
      body: JSON.stringify({ name: '<script>' }),
    });
    expect(bad.status).toBe(400);
    const ok = await raw(h.url, '/s/api/invite/accept', {
      method: 'POST',
      headers: shareHeaders({ ...ip(), 'content-type': 'application/json' }),
      body: JSON.stringify({ name: 'Lena', username: 'lena', password: 'correct horse 42' }),
    });
    expect(ok.status).toBe(200);
    expect(JSON.parse(ok.body)).toEqual(accepted);
  });
});

describe('pages', () => {
  it('/s/e/<token> serves the share page, /s/d/<token> the door page', async () => {
    const tok = 'T'.repeat(43);
    const inv = await raw(h.url, `/s/e/${tok}`, { headers: ip() });
    expect(inv.status).toBe(200);
    expect(inv.body).toContain('Share');
    const door = await raw(h.url, `/s/d/${tok}`, { headers: ip() });
    // The harness UI has no door.html: 503, never the friend page.
    expect(door.status).toBe(503);
    for (const p of [`/s/d/${tok}x`, '/s/d/short', `/s/x/${tok}`, `/s/d/${tok}/x`]) {
      expect((await raw(h.url, p, { headers: ip() })).status, p).toBe(404);
    }
  });

  it('the door page never asks for images, history or other routes', () => {
    const src = fs.readFileSync(path.join(import.meta.dirname, '../ui/src/door.ts'), 'utf8');
    const paths = [...src.matchAll(/'\/s\/api\/[^']*'/g)].map((m) => m[0]);
    expect(paths.sort()).toEqual(["'/s/api/door'", "'/s/api/door/open'"]);
    expect(src).not.toMatch(/innerHTML|<img|image/);
  });

  it('loadUi picks up door.html when the build has it', () => {
    const dir = makeUiDir();
    fs.writeFileSync(path.join(dir, 'door.html'), '<!doctype html><title>Tür</title>');
    const ui = loadUi(dir);
    expect(ui.door?.toString()).toContain('Tür');
    expect(loadUi(makeUiDir()).door).toBeNull();
  });
});
