import { gzipSync } from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import {
  appBackupsResponseSchema,
  appBundleInstallResponseSchema,
  appBundlesResponseSchema,
  appCatalogsResponseSchema,
  appTemplateDetailSchema,
  appTemplatesResponseSchema,
  appVersionsResponseSchema,
  installedAppSchema,
} from '@hz/shared';
import { localTime } from '../src/calendar.js';
import { assertFixedUrl, type CatalogFetch } from '../src/appstore/catalog.js';
import { buildTarGz, readableOf, readTarGz, TarError } from '../src/appstore/tar-stream.js';
import { REPO_APP_TEMPLATES_DIR } from '../src/appstore/templates.js';
import { stepUp, type WsClient } from './agent-helpers.js';
import { appRequest, customTemplate, rpcsOf, withApps, type AppsSetup } from './apps-helpers.js';
import type { TestApp } from './helpers.js';

let t: TestApp | undefined;
const clients: WsClient[] = [];
afterEach(async () => {
  for (const c of clients.splice(0)) c.ws.terminate();
  await t?.app.close();
  t = undefined;
});

async function setup(opts: Parameters<typeof withApps>[1] = {}): Promise<AppsSetup> {
  const s = await withApps(clients, { templatesDir: REPO_APP_TEMPLATES_DIR, ...opts });
  t = s.t;
  return s;
}

const VW = { DOMAIN: 'https://vault.example.ts.net' };

const ids = async (s: AppsSetup, query: string): Promise<string[]> => {
  const res = await appRequest(s, 'GET', `/api/apps/templates${query}`);
  expect(res.statusCode).toBe(200);
  return appTemplatesResponseSchema.parse(res.json()).templates.map((x) => x.id);
};

// ---- search and filters -----------------------------------------------------------------

describe('app store: search and filters', () => {
  it('finds by German and English words, with typos', async () => {
    const s = await setup();
    expect((await ids(s, '?q=passwort'))[0]).toBe('vaultwarden');
    expect((await ids(s, '?q=password'))[0]).toBe('vaultwarden');
    const fotos = await ids(s, '?q=fotos');
    expect(fotos).toContain('immich');
    expect(fotos).toContain('photoprism');
    expect((await ids(s, '?q=jellyfn'))[0]).toBe('jellyfin');
    expect(await ids(s, '?q=werbeblocker')).toContain('adguard-home');
    expect(await ids(s, '?q=zzzzqqqq')).toEqual([]);
  });

  it('drops filler words and falls back to most tokens matching', async () => {
    const s = await setup();
    expect((await ids(s, '?q=password+manager'))[0]).toBe('vaultwarden');
    expect((await ids(s, '?q=self+hosted+password+manager'))[0]).toBe('vaultwarden');
    // No template matches both; the one matching one of two tokens still shows.
    expect(await ids(s, '?q=jellyfin+zzzzqqqq')).toContain('jellyfin');
  });

  it('filters by architecture, RAM, exceptions and installed', async () => {
    const s = await setup();
    const all = await ids(s, '');
    expect(all.length).toBeGreaterThanOrEqual(75);
    const arm = await ids(s, '?arch=arm64');
    expect(arm).not.toContain('mattermost');
    expect(arm.length).toBe(all.length - 1);
    const res = await appRequest(s, 'GET', '/api/apps/templates?maxRamMb=256');
    const small = appTemplatesResponseSchema.parse(res.json()).templates;
    expect(small.every((x) => x.minRamMb <= 256)).toBe(true);
    const plain = await ids(s, '?noExceptions=true');
    for (const id of ['wg-easy', 'adguard-home', 'pihole', 'nginx-proxy-manager']) {
      expect(all).toContain(id);
      expect(plain).not.toContain(id);
    }
    expect(await ids(s, '?installed=true')).toEqual([]);
  });

  it('refuses unknown or oversized query values', async () => {
    const s = await setup();
    for (const q of [
      '?arch=mips',
      '?sort=random',
      '?maxRamMb=abc',
      `?q=${'a'.repeat(101)}`,
      '?x=1',
    ]) {
      expect((await appRequest(s, 'GET', `/api/apps/templates${q}`)).statusCode).toBe(400);
    }
  });
});

// ---- exceptions -------------------------------------------------------------------------

describe('app store: exceptions of built-in templates', () => {
  const wg = (s: AppsSetup, over: Record<string, unknown> = {}) => ({
    templateId: 'wg-easy',
    serverId: s.serverId,
    appId: 'vpn',
    name: 'VPN',
    ...over,
  });

  it('wg-easy (NET_ADMIN) needs step-up and an explicit accept', async () => {
    const s = await setup();
    const noStep = await appRequest(s, 'POST', '/api/apps', wg(s, { acceptExceptions: true }));
    expect(noStep.statusCode).toBe(403);
    expect(noStep.json()).toMatchObject({ error: 'step_up_required' });
    await stepUp(s.t, s.secret, s.cookie);
    const noAccept = await appRequest(s, 'POST', '/api/apps', wg(s));
    expect(noAccept.statusCode).toBe(400);
    expect(noAccept.json().message).toContain('Ausnahmen');
    expect(rpcsOf(s, 'compose.write')).toEqual([]);
    const ok = await appRequest(s, 'POST', '/api/apps', wg(s, { acceptExceptions: true }));
    expect(ok.statusCode).toBe(202);
    await s.idle();
    const written = rpcsOf(s, 'compose.write')[0]?.params as {
      files: Record<string, string>;
      dataDirs?: string[];
    };
    expect(written.files['compose.yml']).toContain('NET_ADMIN');
    expect(written.files['compose.yml']).not.toMatch(/privileged|docker\.sock|network_mode/);
    expect(written.dataDirs).toEqual(['wireguard']);
  });

  it('templates without exceptions install without step-up', async () => {
    const s = await setup();
    const res = await appRequest(s, 'POST', '/api/apps', {
      templateId: 'vaultwarden',
      serverId: s.serverId,
      appId: 'vault',
      name: 'Vault',
      params: VW,
    });
    expect(res.statusCode).toBe(202);
  });

  it('a low port (53) only with the template exception', async () => {
    const s = await setup();
    await stepUp(s.t, s.secret, s.cookie);
    const res = await appRequest(s, 'POST', '/api/apps/templates/adguard-home/preview', {
      templateId: 'adguard-home',
      serverId: s.serverId,
      appId: 'dns',
      name: 'DNS',
    });
    expect(res.json().problems).toEqual([]);
    // Another template must not publish 53.
    const other = await appRequest(s, 'POST', '/api/apps/templates/vaultwarden/preview', {
      templateId: 'vaultwarden',
      serverId: s.serverId,
      appId: 'vault',
      name: 'Vault',
      params: { WEB_PORT: 53 },
    });
    expect(other.json().problems.join(' ')).toMatch(/1024|Port/);
  });

  it('updating an app with exceptions needs step-up again', async () => {
    const s = await setup();
    await stepUp(s.t, s.secret, s.cookie);
    const id = installedAppSchema.parse(
      (await appRequest(s, 'POST', '/api/apps', wg(s, { acceptExceptions: true }))).json(),
    ).id;
    await s.idle();
    s.t.clock.advance(60 * 60_000);
    const res = await appRequest(s, 'POST', `/api/apps/${id}/update`);
    expect(res.statusCode).toBe(403);
    expect(res.json()).toMatchObject({ error: 'step_up_required' });
    await stepUp(s.t, s.secret, s.cookie);
    const writes = rpcsOf(s, 'compose.write').length;
    for (const body of [undefined, {}, { acceptExceptions: false }]) {
      const no = await appRequest(s, 'POST', `/api/apps/${id}/update`, body);
      expect(no.statusCode).toBe(400);
      expect(no.json().message).toContain('Ausnahmen');
    }
    expect(rpcsOf(s, 'compose.write')).toHaveLength(writes);
    const ok = await appRequest(s, 'POST', `/api/apps/${id}/update`, { acceptExceptions: true });
    expect(ok.statusCode).toBe(202);
    await s.idle();
    expect(rpcsOf(s, 'compose.write')).toHaveLength(writes + 1);
  });

  it('changing values of an app with exceptions needs the accept as well', async () => {
    const s = await setup();
    await stepUp(s.t, s.secret, s.cookie);
    const id = installedAppSchema.parse(
      (await appRequest(s, 'POST', '/api/apps', wg(s, { acceptExceptions: true }))).json(),
    ).id;
    await s.idle();
    const writes = rpcsOf(s, 'compose.write').length;
    const no = await appRequest(s, 'PUT', `/api/apps/${id}/params`, {
      params: { INSECURE: false },
    });
    expect(no.statusCode).toBe(400);
    expect(no.json().message).toContain('Ausnahmen');
    expect(rpcsOf(s, 'compose.write')).toHaveLength(writes);
    const ok = await appRequest(s, 'PUT', `/api/apps/${id}/params`, {
      params: { INSECURE: false },
      acceptExceptions: true,
    });
    expect(ok.statusCode).toBe(202);
  });

  it('rolling back to a version with exceptions needs the accept', async () => {
    const s = await setup();
    await stepUp(s.t, s.secret, s.cookie);
    const id = installedAppSchema.parse(
      (await appRequest(s, 'POST', '/api/apps', wg(s, { acceptExceptions: true }))).json(),
    ).id;
    await s.idle();
    await appRequest(s, 'POST', `/api/apps/${id}/update`, { acceptExceptions: true });
    await s.idle();
    const v = appVersionsResponseSchema.parse(
      (await appRequest(s, 'GET', `/api/apps/${id}/versions`)).json(),
    );
    expect(v.history[0]?.exceptions.map((x) => x.kind)).toContain('cap_add');
    expect(v.exceptions.length).toBeGreaterThan(0);
    const body = { index: 0, confirmName: 'vpn' };
    const writes = rpcsOf(s, 'compose.write').length;
    const no = await appRequest(s, 'POST', `/api/apps/${id}/rollback`, body);
    expect(no.statusCode).toBe(400);
    expect(no.json().message).toContain('Ausnahmen');
    expect(rpcsOf(s, 'compose.write')).toHaveLength(writes);
    const ok = await appRequest(s, 'POST', `/api/apps/${id}/rollback`, {
      ...body,
      acceptExceptions: true,
    });
    expect(ok.statusCode).toBe(202);
    await s.idle();
    expect(rpcsOf(s, 'compose.write')).toHaveLength(writes + 1);
  });
});

describe('app store: never socket, privileged or host network', () => {
  const unsafe: [string, string, Record<string, unknown>?][] = [
    ['docker socket', '      - /var/run/docker.sock:/var/run/docker.sock'],
    ['privileged', '    privileged: true', {}],
    ['host network', '    network_mode: host', {}],
    ['cap_add', '    cap_add:\n      - NET_ADMIN', {}],
    ['devices', '    devices:\n      - /dev/dri:/dev/dri', {}],
    ['sysctls (list)', '    sysctls:\n      - net.ipv4.ip_forward=1', {}],
    ['sysctls (map)', '    sysctls:\n      net.ipv4.ip_forward: 1', {}],
    ['sysctls (other key)', '    sysctls:\n      kernel.shm_rmid_forced: 1', {}],
    ['absolute path', '      - /etc:/host-etc'],
    ['.. path', '      - ./data/../../../etc:/x'],
    ['home path', '      - ~/secrets:/x'],
    ['data dot dot', '      - ./data/a/../../..:/x'],
  ];
  const compose = (line: string, inService: boolean) =>
    inService
      ? `services:\n  web:\n    image: nginx:1.27\n${line}\n    ports:\n      - "\${BIND}:\${WEB_PORT}:80"\n`
      : `services:\n  web:\n    image: nginx:1.27\n    ports:\n      - "\${BIND}:\${WEB_PORT}:80"\n    volumes:\n${line}\n`;

  it.each(unsafe)('custom template with %s is refused', async (_label, line, inService) => {
    const s = await setup();
    const res = await appRequest(
      s,
      'POST',
      '/api/apps/templates',
      customTemplate(compose(line, inService !== undefined)),
    );
    expect(res.statusCode).toBe(400);
  });

  it('a custom template cannot bring sysctls, not even with sysctl metadata', async () => {
    const s = await setup();
    const res = await appRequest(
      s,
      'POST',
      '/api/apps/templates',
      customTemplate(compose('    sysctls:\n      - net.ipv4.ip_forward=1', true), {
        exceptions: [{ kind: 'sysctl', value: 'net.ipv4.ip_forward', reason: 'Ich will das' }],
      }),
    );
    expect(res.statusCode).toBe(400);
    expect(res.json().message).toMatch(/Ausnahme|sysctl/);
  });

  it('a custom template cannot bring exceptions, not even with metadata', async () => {
    const s = await setup();
    const res = await appRequest(
      s,
      'POST',
      '/api/apps/templates',
      customTemplate(compose('    cap_add:\n      - NET_ADMIN', true), {
        exceptions: [{ kind: 'cap_add', value: 'NET_ADMIN', reason: 'Ich will das' }],
      }),
    );
    expect(res.statusCode).toBe(400);
    expect(res.json().message).toMatch(/Ausnahme|cap_add/);
  });

  it('every built-in exception is from the allowlist; none is privileged or the socket', async () => {
    const s = await setup();
    const list = appTemplatesResponseSchema.parse(
      (await appRequest(s, 'GET', '/api/apps/templates')).json(),
    ).templates;
    for (const x of list) {
      const d = appTemplateDetailSchema.parse(
        (await appRequest(s, 'GET', `/api/apps/templates/${x.id}`)).json(),
      );
      expect(d.compose).not.toMatch(/privileged|docker\.sock|pid:\s*host|ipc:\s*host/);
      if (x.exceptions.length === 0) expect(d.compose).not.toMatch(/cap_add|devices:|network_mode/);
    }
  });
});

// ---- bundles ----------------------------------------------------------------------------

describe('app store: bundles', () => {
  it('lists bundles and installs smarthome-basis (3 apps) on the server', async () => {
    const s = await setup();
    const list = appBundlesResponseSchema.parse(
      (await appRequest(s, 'GET', '/api/apps/bundles')).json(),
    ).bundles;
    const smart = list.find((b) => b.id === 'smarthome-basis');
    expect(smart?.apps.map((a) => a.id)).toEqual(['home-assistant', 'mosquitto', 'zigbee2mqtt']);
    expect(smart?.exceptions).toBe(false);
    const res = await appRequest(s, 'POST', '/api/apps/bundles/smarthome-basis/install', {
      serverId: s.serverId,
    });
    expect(res.statusCode).toBe(202);
    const apps = appBundleInstallResponseSchema.parse(res.json()).apps;
    expect(apps.map((a) => a.appId)).toEqual(['home-assistant', 'mosquitto', 'zigbee2mqtt']);
    await s.idle();
    expect(rpcsOf(s, 'compose.write')).toHaveLength(3);
    expect(rpcsOf(s, 'compose.up')).toHaveLength(3);
  });

  it('nothing is installed when one app of the bundle conflicts', async () => {
    const s = await setup();
    s.behaviour.listening.push({ proto: 'tcp', address: '0.0.0.0', port: 1883 });
    await s.sendInventory();
    const res = await appRequest(s, 'POST', '/api/apps/bundles/smarthome-basis/install', {
      serverId: s.serverId,
    });
    expect(res.statusCode).toBe(409);
    await s.idle();
    expect(rpcsOf(s, 'compose.write')).toEqual([]);
    expect((await appRequest(s, 'GET', '/api/apps')).json().apps).toEqual([]);
  });

  it('a bundle with exceptions needs step-up (dns-werbefrei: port 53)', async () => {
    const s = await setup();
    const res = await appRequest(s, 'POST', '/api/apps/bundles/dns-werbefrei/install', {
      serverId: s.serverId,
      acceptExceptions: true,
    });
    expect(res.statusCode).toBe(403);
  });
});

// ---- imported catalogs ------------------------------------------------------------------

const COMMIT = `${'0123456789abcdef'.repeat(2)}01234567`;
const GOOD = `services:
  good:
    image: nginx:1.27.3
    container_name: good
    ports:
      - target: 80
        published: "80"
        protocol: tcp
    volumes:
      - /DATA/AppData/$AppID/html:/usr/share/nginx/html
    labels:
      evil: "\${HZ_SECRET_KEY}"
x-casaos:
  architectures: [amd64, arm64]
  title: { en_us: Good App }
  tagline: { en_us: A harmless web server }
  category: Utilities
  port_map: "80"
`;
const EVIL = `services:
  evil:
    image: portainer/portainer-ce:2.21.4
    privileged: true
    network_mode: host
    cap_add: [SYS_ADMIN]
    ports:
      - "9443:9443"
    volumes:
      - /var/run/docker.sock:/var/run/docker.sock
      - /:/host
x-casaos:
  architectures: [amd64]
  title: { en_us: Evil }
  category: Utilities
`;
const SYSCTL = `services:
  sysy:
    image: nginx:1.27.3
    sysctls:
      net.ipv4.ip_forward: 1
    ports:
      - "8082:80"
x-casaos:
  architectures: [amd64]
  title: { en_us: Sysy }
`;
const LATEST = `services:
  floaty:
    image: nginx:latest
    ports:
      - "8081:80"
x-casaos:
  architectures: [amd64]
  title: { en_us: Floaty }
`;

function casaosArchive(): Buffer {
  return buildTarGz(
    [
      { path: 'CasaOS-AppStore-main/Apps/Good/docker-compose.yml', content: GOOD },
      { path: 'CasaOS-AppStore-main/Apps/Evil/docker-compose.yml', content: EVIL },
      { path: 'CasaOS-AppStore-main/Apps/Floaty/docker-compose.yml', content: LATEST },
      { path: 'CasaOS-AppStore-main/Apps/Sysy/docker-compose.yml', content: SYSCTL },
      { path: 'CasaOS-AppStore-main/README.md', content: 'readme' },
    ],
    COMMIT,
    (b) => gzipSync(b),
  );
}

function fakeFetch(answer: () => { status: number; body: Buffer | null }) {
  const calls: { url: string; redirect: string }[] = [];
  const fetchFn: CatalogFetch = async (url, init) => {
    calls.push({ url, redirect: init.redirect });
    const a = answer();
    return new Response(a.body, { status: a.status });
  };
  return { calls, fetchFn };
}

describe('app store: imported catalogs', () => {
  async function withCatalog(answer: () => { status: number; body: Buffer | null }) {
    const f = fakeFetch(answer);
    const s = await setup({ features: { apps: { catalogFetch: f.fetchFn } } });
    return { s, f };
  }
  const catalogs = async (s: AppsSetup) =>
    appCatalogsResponseSchema.parse((await appRequest(s, 'GET', '/api/apps/catalogs')).json())
      .catalogs;

  it('is off by default; switching on needs step-up; Umbrel stays off (license)', async () => {
    const { s, f } = await withCatalog(() => ({ status: 200, body: casaosArchive() }));
    expect((await catalogs(s)).map((c) => [c.id, c.enabled])).toEqual([
      ['casaos', false],
      ['umbrel', false],
    ]);
    expect((await appRequest(s, 'POST', '/api/apps/catalogs/casaos/refresh')).statusCode).toBe(409);
    expect(
      (await appRequest(s, 'PUT', '/api/apps/catalogs/casaos', { enabled: true })).statusCode,
    ).toBe(403);
    await stepUp(s.t, s.secret, s.cookie);
    expect(
      (await appRequest(s, 'PUT', '/api/apps/catalogs/umbrel', { enabled: true })).statusCode,
    ).toBe(409);
    expect(f.calls).toEqual([]);
  });

  it('imports through the same check: socket app blocked, good app installs with new ports', async () => {
    const { s, f } = await withCatalog(() => ({ status: 200, body: casaosArchive() }));
    await stepUp(s.t, s.secret, s.cookie);
    await appRequest(s, 'PUT', '/api/apps/catalogs/casaos', { enabled: true });
    expect((await appRequest(s, 'POST', '/api/apps/catalogs/casaos/refresh')).statusCode).toBe(202);
    await s.t.app.hzCore.features.apps.catalogs.idle();
    expect(f.calls).toEqual([
      {
        url: 'https://codeload.github.com/IceWhaleTech/CasaOS-AppStore/tar.gz/refs/heads/main',
        redirect: 'manual',
      },
    ]);
    const pending = (await catalogs(s))[0]?.pending;
    expect(pending?.commit).toBe(COMMIT);
    expect(pending?.added.sort()).toEqual([
      'casaos-evil',
      'casaos-floaty',
      'casaos-good',
      'casaos-sysy',
    ]);
    // Nothing is usable before "Übernehmen".
    expect(await ids(s, '?source=catalog')).toEqual([]);
    const wrong = await appRequest(s, 'POST', '/api/apps/catalogs/casaos/apply', {
      commit: 'f'.repeat(40),
    });
    expect(wrong.statusCode).toBe(409);
    expect(
      (await appRequest(s, 'POST', '/api/apps/catalogs/casaos/apply', { commit: COMMIT }))
        .statusCode,
    ).toBe(200);

    const list = appTemplatesResponseSchema.parse(
      (await appRequest(s, 'GET', '/api/apps/templates?source=catalog')).json(),
    ).templates;
    const byId = new Map(list.map((x) => [x.id, x]));
    expect(byId.get('casaos-evil')?.blocked).toMatch(/Docker-Socket/);
    expect(byId.get('casaos-floaty')?.blocked).toMatch(/feste Version/);
    expect(byId.get('casaos-good')?.blocked).toBeNull();
    // sysctls only come with a built-in template's exception, never from a catalog.
    expect(byId.get('casaos-sysy')?.blocked).toMatch(/Kernel-Einstellungen/);
    const sysy = await appRequest(s, 'POST', '/api/apps', {
      templateId: 'casaos-sysy',
      serverId: s.serverId,
      appId: 'sysy',
      name: 'Sysy',
    });
    expect(sysy.statusCode).toBe(400);
    for (const x of list) expect(x.exceptions).toEqual([]);

    const evil = await appRequest(s, 'POST', '/api/apps', {
      templateId: 'casaos-evil',
      serverId: s.serverId,
      appId: 'evil',
      name: 'Evil',
    });
    expect(evil.statusCode).toBe(400);

    const detail = appTemplateDetailSchema.parse(
      (await appRequest(s, 'GET', '/api/apps/templates/casaos-good')).json(),
    );
    expect(detail.origin).toMatchObject({
      catalog: 'casaos',
      license: 'Apache-2.0',
      commit: COMMIT,
    });
    expect(detail.compose).not.toContain('container_name');
    expect(detail.compose).not.toContain('HZ_SECRET_KEY');
    expect(detail.compose).toContain('./data/');
    expect(detail.meta.exceptions).toEqual([]);

    const good = await appRequest(s, 'POST', '/api/apps', {
      templateId: 'casaos-good',
      serverId: s.serverId,
      appId: 'good',
      name: 'Good',
    });
    expect(good.statusCode).toBe(202);
    await s.idle();
    const written = (rpcsOf(s, 'compose.write')[0]?.params as { files: Record<string, string> })
      .files;
    expect(written['compose.yml']).toMatch(/\$\{BIND\}:\$\{PORT_1\}:80/);
    expect(written['.env']).toMatch(/PORT_1=['"]?10080/);
    const app = installedAppSchema.parse(good.json());
    expect(app.source).toBe('catalog');
    expect(app.ports.every((p) => p.port >= 1024)).toBe(true);
  });

  it('never follows a redirect and refuses a non-200 answer', async () => {
    const { s, f } = await withCatalog(() => ({ status: 302, body: null }));
    await stepUp(s.t, s.secret, s.cookie);
    await appRequest(s, 'PUT', '/api/apps/catalogs/casaos', { enabled: true });
    await appRequest(s, 'POST', '/api/apps/catalogs/casaos/refresh');
    await s.t.app.hzCore.features.apps.catalogs.idle();
    expect(f.calls).toHaveLength(1);
    const c = (await catalogs(s))[0];
    expect(c?.pending).toBeNull();
    expect(c?.lastError).toContain('302');
  });

  it('refuses an archive without commit or with garbage', async () => {
    const answers = [
      buildTarGz([{ path: 'x/Apps/A/docker-compose.yml', content: GOOD }], null, (b) =>
        gzipSync(b),
      ),
      Buffer.from('not a gzip'),
    ];
    let i = 0;
    const { s } = await withCatalog(() => ({ status: 200, body: answers[i++] ?? null }));
    await stepUp(s.t, s.secret, s.cookie);
    await appRequest(s, 'PUT', '/api/apps/catalogs/casaos', { enabled: true });
    for (let n = 0; n < 2; n += 1) {
      // Refresh has a cooldown of one minute.
      if (n > 0) {
        expect((await appRequest(s, 'POST', '/api/apps/catalogs/casaos/refresh')).statusCode).toBe(
          429,
        );
        s.t.clock.advance(61_000);
      }
      await appRequest(s, 'POST', '/api/apps/catalogs/casaos/refresh');
      await s.t.app.hzCore.features.apps.catalogs.idle();
      const c = (await catalogs(s))[0];
      expect(c?.pending).toBeNull();
      expect(c?.lastError).toBeTruthy();
    }
  });

  it('the fixed URL must be https on exactly the host', () => {
    const base = {
      id: 'casaos' as const,
      name: 'x',
      license: 'x',
      licenseOk: true,
      prefix: 'casaos',
      format: 'casaos' as const,
      host: 'codeload.github.com',
    };
    expect(() => assertFixedUrl({ ...base, url: 'https://codeload.github.com/a' })).not.toThrow();
    for (const url of [
      'http://codeload.github.com/a',
      'https://codeload.github.com.evil.example/a',
      'https://evil.example/codeload.github.com',
      'https://user@codeload.github.com/a',
      'https://codeload.github.com:8443/a',
    ]) {
      expect(() => assertFixedUrl({ ...base, url })).toThrow();
    }
  });
});

describe('tar reader limits', () => {
  const limits = {
    maxCompressedBytes: 1e6,
    maxUnpackedBytes: 1e6,
    maxFiles: 5,
    maxFileBytes: 1000,
  };
  const gz = (entries: { path: string; content: string }[]) =>
    buildTarGz(entries, COMMIT, (b) => gzipSync(b));

  it('keeps wanted files, reads the commit, resolves long names', async () => {
    const long = `${'d'.repeat(120)}/Apps/X/docker-compose.yml`;
    const r = await readTarGz(
      readableOf(
        gz([
          { path: long, content: 'a' },
          { path: 'skip.txt', content: 'b' },
        ]),
      ),
      (p) => p.endsWith('.yml'),
      limits,
    );
    expect([...r.files.keys()]).toEqual([long]);
    expect(r.globalComment).toBe(COMMIT);
  });

  it('stops at the download, unpacked, file count and file size limits', async () => {
    const many = Array.from({ length: 10 }, (_, i) => ({ path: `f${i}.yml`, content: 'x' }));
    await expect(readTarGz(readableOf(gz(many)), () => true, limits)).rejects.toBeInstanceOf(
      TarError,
    );
    const big = gz([{ path: 'a.yml', content: 'x'.repeat(200_000) }]);
    await expect(
      readTarGz(readableOf(big), () => true, { ...limits, maxUnpackedBytes: 10_000 }),
    ).rejects.toBeInstanceOf(TarError);
    await expect(
      readTarGz(readableOf(big), () => true, { ...limits, maxCompressedBytes: 100 }),
    ).rejects.toBeInstanceOf(TarError);
    // A file over maxFileBytes is skipped, not kept.
    const r = await readTarGz(
      readableOf(gz([{ path: 'a.yml', content: 'x'.repeat(5000) }])),
      () => true,
      limits,
    );
    expect(r.files.size).toBe(0);
    await expect(
      readTarGz(readableOf(big.subarray(0, big.length - 40)), () => true, limits),
    ).rejects.toBeInstanceOf(Error);
  });
});

// ---- versions, rollback, backups --------------------------------------------------------

describe('app store: versions and rollback', () => {
  it('keeps the previous versions; rollback needs step-up and the app name', async () => {
    const s = await setup();
    const id = installedAppSchema.parse(
      (
        await appRequest(s, 'POST', '/api/apps', {
          templateId: 'vaultwarden',
          serverId: s.serverId,
          appId: 'vault',
          name: 'Vault',
          params: VW,
        })
      ).json(),
    ).id;
    await s.idle();
    let v = appVersionsResponseSchema.parse(
      (await appRequest(s, 'GET', `/api/apps/${id}/versions`)).json(),
    );
    expect(v.history).toEqual([]);
    expect(v.available).toBe(v.current);
    expect((await appRequest(s, 'POST', `/api/apps/${id}/update`)).statusCode).toBe(202);
    await s.idle();
    v = appVersionsResponseSchema.parse(
      (await appRequest(s, 'GET', `/api/apps/${id}/versions`)).json(),
    );
    expect(v.history).toHaveLength(1);

    const body = { index: 0, confirmName: 'vault' };
    expect((await appRequest(s, 'POST', `/api/apps/${id}/rollback`, body)).statusCode).toBe(403);
    await stepUp(s.t, s.secret, s.cookie);
    expect(
      (await appRequest(s, 'POST', `/api/apps/${id}/rollback`, { ...body, confirmName: 'x' }))
        .statusCode,
    ).toBe(400);
    expect(
      (await appRequest(s, 'POST', `/api/apps/${id}/rollback`, { ...body, index: 3 })).statusCode,
    ).toBe(404);
    const writes = rpcsOf(s, 'compose.write').length;
    expect((await appRequest(s, 'POST', `/api/apps/${id}/rollback`, body)).statusCode).toBe(202);
    await s.idle();
    expect(rpcsOf(s, 'compose.write')).toHaveLength(writes + 1);
    expect(
      installedAppSchema.parse((await appRequest(s, 'GET', '/api/apps')).json().apps[0]).status,
    ).toBe('running');
  });
});

describe('app store: backups', () => {
  async function installed(s: AppsSetup): Promise<string> {
    const id = installedAppSchema.parse(
      (
        await appRequest(s, 'POST', '/api/apps', {
          templateId: 'vaultwarden',
          serverId: s.serverId,
          appId: 'vault',
          name: 'Vault',
          params: VW,
        })
      ).json(),
    ).id;
    await s.idle();
    return id;
  }

  it('backup now, list, schedule; restore needs step-up and stops and starts the app', async () => {
    const s = await setup();
    const id = await installed(s);
    let r = appBackupsResponseSchema.parse(
      (await appRequest(s, 'GET', `/api/apps/${id}/backups`)).json(),
    );
    expect(r.backups).toEqual([]);
    expect(r.schedule).toEqual({ enabled: false, hour: 3, keep: 7 });
    expect((await appRequest(s, 'POST', `/api/apps/${id}/backups`)).statusCode).toBe(202);
    await s.idle();
    expect(rpcsOf(s, 'app.backup').map((x) => x.params)).toEqual([{ appId: 'vault', keep: 7 }]);
    r = appBackupsResponseSchema.parse(
      (await appRequest(s, 'GET', `/api/apps/${id}/backups`)).json(),
    );
    expect(r.backups.map((b) => b.fileName)).toEqual(['vault-20261130-030000.tar.zst']);
    expect(r.lastBackupAt).not.toBeNull();

    const sched = await appRequest(s, 'PUT', `/api/apps/${id}/backups/schedule`, {
      enabled: true,
      hour: 4,
      keep: 3,
    });
    expect(appBackupsResponseSchema.parse(sched.json()).schedule).toEqual({
      enabled: true,
      hour: 4,
      keep: 3,
    });

    const body = { fileName: 'vault-20261130-030000.tar.zst', confirmName: 'vault' };
    expect((await appRequest(s, 'POST', `/api/apps/${id}/restore`, body)).statusCode).toBe(403);
    await stepUp(s.t, s.secret, s.cookie);
    for (const bad of [
      { ...body, confirmName: 'nope' },
      { ...body, fileName: '../../etc/passwd' },
      { ...body, fileName: 'vault-20261130-030000.tar.zst/../x' },
    ]) {
      expect((await appRequest(s, 'POST', `/api/apps/${id}/restore`, bad)).statusCode).toBe(400);
    }
    const before = s.rpcs.length;
    expect((await appRequest(s, 'POST', `/api/apps/${id}/restore`, body)).statusCode).toBe(202);
    await s.idle();
    expect(
      s.rpcs
        .slice(before)
        .map((x) => x.action)
        .filter((a) => typeof a === 'string' && (a.startsWith('compose.') || a.startsWith('app.'))),
    ).toEqual(['compose.down', 'app.restore', 'compose.up']);
  });

  it('a backup with links is marked and cannot be restored', async () => {
    const s = await setup();
    const id = await installed(s);
    s.behaviour.restorable = false;
    expect((await appRequest(s, 'POST', `/api/apps/${id}/backups`)).statusCode).toBe(202);
    await s.idle();
    const r = appBackupsResponseSchema.parse(
      (await appRequest(s, 'GET', `/api/apps/${id}/backups`)).json(),
    );
    expect(r.backups.map((b) => [b.fileName, b.restorable])).toEqual([
      ['vault-20261130-030000.tar.zst', false],
    ]);
    expect(r.lastError).toMatch(/nicht wiederherstellbar/);
    await stepUp(s.t, s.secret, s.cookie);
    const before = s.rpcs.length;
    const res = await appRequest(s, 'POST', `/api/apps/${id}/restore`, {
      fileName: 'vault-20261130-030000.tar.zst',
      confirmName: 'vault',
    });
    expect(res.statusCode).toBe(409);
    expect(res.json().message).toMatch(/nicht wiederherstellbar/);
    expect(s.rpcs.slice(before).map((x) => x.action)).not.toContain('compose.down');
  });

  it('the schedule backs up once at the chosen hour', async () => {
    const s = await setup();
    const id = await installed(s);
    const hour = localTime(s.t.clock.t).hour;
    await appRequest(s, 'PUT', `/api/apps/${id}/backups/schedule`, {
      enabled: true,
      hour,
      keep: 2,
    });
    const svc = s.t.app.hzCore.features.apps.service;
    svc.backupTick();
    await s.idle();
    svc.backupTick();
    await s.idle();
    expect(rpcsOf(s, 'app.backup').map((x) => x.params)).toEqual([{ appId: 'vault', keep: 2 }]);
    // another hour: nothing
    await appRequest(s, 'PUT', `/api/apps/${id}/backups/schedule`, {
      enabled: true,
      hour: (hour + 1) % 24,
      keep: 2,
    });
    s.t.clock.advance(24 * 3_600_000);
    svc.backupTick();
    await s.idle();
    expect(rpcsOf(s, 'app.backup')).toHaveLength(1);
  });

  it('a removed app forgets its history and schedule', async () => {
    const s = await setup();
    const id = await installed(s);
    await appRequest(s, 'PUT', `/api/apps/${id}/backups/schedule`, {
      enabled: true,
      hour: 1,
      keep: 2,
    });
    await stepUp(s.t, s.secret, s.cookie);
    await appRequest(s, 'DELETE', `/api/apps/${id}`, { confirmName: 'vault' });
    await s.idle();
    const keys = s.t.db.sqlite
      .prepare("SELECT key FROM settings WHERE key LIKE 'apps.%'")
      .all() as { key: string }[];
    expect(keys.filter((k) => k.key.endsWith(id))).toEqual([]);
    expect((await appRequest(s, 'GET', `/api/apps/${id}/versions`)).statusCode).toBe(404);
  });
});
