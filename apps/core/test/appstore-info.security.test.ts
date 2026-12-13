import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createInfoServer, infoHostname, renderInfoPage } from '../src/appstore-info.js';

describe('app-store info page', () => {
  const server = createInfoServer({ hostname: 'nookbase' });
  let base = '';
  beforeAll(async () => {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('accepts only a plain machine name and falls back otherwise', () => {
    expect(infoHostname('Nookbase-2')).toBe('nookbase-2');
    expect(infoHostname(undefined)).toBe('nookbase');
    expect(infoHostname('<script>')).toBe('nookbase');
    expect(infoHostname('a.b')).toBe('nookbase');
    expect(infoHostname('-x')).toBe('nookbase');
  });

  it('names the tailnet address and never a LAN or public one', () => {
    const html = renderInfoPage({ hostname: 'nookbase' });
    expect(html).toContain('https://nookbase.&lt;your-tailnet&gt;.ts.net');
    expect(html).not.toMatch(/<script/i);
    expect(html).not.toMatch(/https?:\/\/(?:\d{1,3}\.){3}\d{1,3}/);
  });

  it('serves the static page with a strict CSP', async () => {
    const res = await fetch(`${base}/api/health`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-security-policy')).toContain("default-src 'none'");
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(await res.text()).toContain('runs in your tailnet');
  });

  it('refuses anything but GET and HEAD, so it can never act as a proxy or API', async () => {
    for (const method of ['POST', 'PUT', 'DELETE', 'PATCH']) {
      const res = await fetch(`${base}/api/auth/login`, { method, body: '{}' });
      expect(res.status).toBe(405);
    }
  });

  it('answers the health probe', async () => {
    const res = await fetch(`${base}/healthz`);
    expect(await res.text()).toBe('ok\n');
  });
});
