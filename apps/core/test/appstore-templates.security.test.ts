// The app-store templates (deploy/appstores, docs/APP-STORES.md) must keep the core
// off the LAN and the internet: it shares the Tailscale container's network, binds
// 127.0.0.1, publishes no port, and the serve config never turns on Funnel.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

const root = join(import.meta.dirname, '..', '..', '..', 'deploy', 'appstores');
const read = (p: string): string => readFileSync(join(root, p), 'utf8');

const SERVE = {
  TCP: { '443': { HTTPS: true } },
  Web: { '${TS_CERT_DOMAIN}:443': { Handlers: { '/': { Proxy: 'http://127.0.0.1:8080' } } } },
};

function serveConfigOf(command: string): unknown {
  const m =
    /echo ([A-Za-z0-9+/=]+) \| base64 -d > \/tmp\/serve\.json && exec \/usr\/local\/bin\/containerboot$/.exec(
      command.trim(),
    );
  expect(m, 'serve command shape').not.toBeNull();
  return JSON.parse(Buffer.from(m?.[1] ?? '', 'base64').toString('utf8'));
}

interface Service {
  image?: string;
  ports?: unknown[];
  network_mode?: string;
  environment?: Record<string, string>;
  command?: string[] | string;
  read_only?: boolean;
  cap_drop?: string[];
  security_opt?: string[];
  user?: string;
}

const composeFiles = {
  casaos: 'casaos/docker-compose.yml',
  umbrel: 'umbrel/puffybooy-nookbase/docker-compose.yml',
};

describe.each(Object.entries(composeFiles))('%s template', (_name, file) => {
  const doc = parse(read(file)) as { services: Record<string, Service> };
  const { tailscale, core, info } = doc.services;

  it('runs the core only inside the Tailscale namespace on loopback, without ports', () => {
    expect(core?.network_mode).toBe('service:tailscale');
    expect(core?.environment?.HZ_HOST).toBe('127.0.0.1');
    expect(core?.ports).toBeUndefined();
    expect(core?.environment?.HZ_SECRET_KEY_FILE).toBe('/secrets/hz.key');
    expect(JSON.stringify(core?.environment)).not.toMatch(/HZ_SECRET_KEY"/);
    expect(core?.read_only).toBe(true);
    expect(core?.cap_drop).toEqual(['ALL']);
    expect(core?.security_opt).toContain('no-new-privileges:true');
  });

  it('serves HTTPS in the tailnet to 127.0.0.1:8080 and never enables Funnel', () => {
    expect(tailscale?.image).toMatch(/^tailscale\/tailscale:v\d+\.\d+\.\d+@sha256:[0-9a-f]{64}$/);
    expect(tailscale?.ports).toBeUndefined();
    expect(tailscale?.environment?.TS_USERSPACE).toBe('false');
    expect((tailscale as { labels?: Record<string, string> })?.labels?.['hz.role']).toBe(
      'core-net',
    );
    expect((tailscale as { cap_add?: string[] })?.cap_add).toEqual(['NET_ADMIN', 'NET_RAW']);
    expect(tailscale?.cap_drop).toEqual(['ALL']);
    expect(tailscale?.security_opt).toContain('no-new-privileges:true');
    expect(tailscale?.environment?.TS_SERVE_CONFIG).toBe('/tmp/serve.json');
    const cmd = Array.isArray(tailscale?.command) ? tailscale.command.join(' ') : '';
    expect(serveConfigOf(cmd)).toEqual(SERVE);
    expect(JSON.stringify(doc)).not.toMatch(/funnel/i);
  });

  it('exposes only the static info page, never the core', () => {
    expect(info?.command).toEqual(['node', 'dist/appstore-info.js']);
    expect(info?.network_mode).toBeUndefined();
    expect(info?.read_only).toBe(true);
    expect(info?.cap_drop).toEqual(['ALL']);
    for (const [name, svc] of Object.entries(doc.services)) {
      if (name !== 'info') expect(svc.ports, name).toBeUndefined();
    }
  });
});

describe('umbrel data folders', () => {
  it('ship in the app folder, so umbrelOS creates them for uid 1000 and not as root', () => {
    for (const dir of ['core', 'secrets', 'tailscale']) {
      expect(existsSync(join(root, 'umbrel', 'puffybooy-nookbase', 'data', dir, '.gitkeep'))).toBe(
        true,
      );
    }
  });
});

describe('unraid templates', () => {
  const ts = read('unraid/nookbase-tailscale.xml');
  const core = read('unraid/nookbase.xml');
  const tag = (xml: string, name: string): string =>
    new RegExp(`<${name}>([^<]*)</${name}>`).exec(xml)?.[1] ?? '';
  const unescape = (s: string): string =>
    s.replaceAll('&gt;', '>').replaceAll('&lt;', '<').replaceAll('&amp;', '&');

  it('joins the Tailscale container, binds loopback and publishes no port', () => {
    expect(tag(core, 'Network')).toBe('container:Nookbase-Tailscale');
    expect(tag(ts, 'Name')).toBe('Nookbase-Tailscale');
    expect(tag(ts, 'Repository')).toMatch(
      /^tailscale\/tailscale:v\d+\.\d+\.\d+@sha256:[0-9a-f]{64}$/,
    );
    expect(tag(ts, 'Network')).toBe('bridge');
    expect(core + ts).not.toMatch(/Type="Port"/);
    expect(core).toMatch(/Target="HZ_HOST"[^>]*>127\.0\.0\.1</);
    expect(core).toMatch(/Target="HZ_SECRET_KEY_FILE"[^>]*>\/secrets\/hz\.key</);
    expect(tag(core, 'ExtraParams')).toContain('--read-only');
    expect(tag(core, 'ExtraParams')).toContain('--cap-drop=ALL');
    expect(tag(core, 'ExtraParams')).toContain('--security-opt=no-new-privileges:true');
    expect(tag(core, 'Privileged') + tag(ts, 'Privileged')).toBe('falsefalse');
  });

  it('writes the same serve config, without Funnel', () => {
    const post = /^-c '(.*)'$/.exec(unescape(tag(ts, 'PostArgs')));
    expect(post).not.toBeNull();
    expect(serveConfigOf(post?.[1] ?? '')).toEqual(SERVE);
    // Comments and descriptions may say Funnel is off; what Unraid runs must not name it.
    const runs = (xml: string): string =>
      [
        tag(xml, 'ExtraParams'),
        tag(xml, 'PostArgs'),
        ...[...xml.matchAll(/Target="([^"]*)"[^>]*>([^<]*)</g)].map((m) => `${m[1]}=${m[2]}`),
      ].join('\n');
    expect(runs(ts) + runs(core)).not.toMatch(/funnel/i);
    expect(ts).toMatch(/Target="TS_USERSPACE"[^>]*>false</);
    expect(tag(ts, 'ExtraParams')).toContain('--label=hz.role=core-net');
    expect(tag(ts, 'ExtraParams')).toContain('--cap-drop=ALL');
  });
});
