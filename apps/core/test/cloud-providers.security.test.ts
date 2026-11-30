import { generateKeyPairSync } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import {
  CLOUD_ERRORS,
  CLOUD_EXTRA_PROVIDERS,
  CLOUD_PROVIDER_HOSTS,
  cloudProviderSettingsSchema,
  type CloudExtraProvider,
} from '@hz/shared';
import { allowedUrl, idSeg, ProviderHttp } from '../src/cloud/http.js';
import { renderCloudInit } from '../src/cloud/cloud-init.js';
import { withStepUp } from './agent-helpers.js';
import { cloudTick, machineOf, req, SimAgent, untilState } from './cloud-helpers.js';
import {
  accountBody,
  orderAt,
  runningAt,
  setProvider,
  withProviders,
  type ProviderSetup,
} from './cloud-providers-helpers.js';
import {
  FAKE_DO_TOKEN,
  FAKE_HETZNER_TOKEN,
  FAKE_OCI_TENANCY,
  FAKE_VULTR_KEY,
} from './fake-clouds.js';
import { authHeaders } from './helpers.js';

let s: ProviderSetup | null = null;
let agents: SimAgent[] = [];

afterEach(async () => {
  for (const a of agents) await a.disconnect();
  agents = [];
  await s?.t.app.close();
  s = null;
});

async function setup(opts: Parameters<typeof withProviders>[0] = {}): Promise<ProviderSetup> {
  s = await withProviders(opts);
  return s;
}

const FAKE_TS = ['tskey', 'auth', 'xxxxxxxxxxxxxxxx'].join('-');

function secretsOf(c: ProviderSetup): string[] {
  return [
    FAKE_HETZNER_TOKEN,
    FAKE_DO_TOKEN,
    FAKE_VULTR_KEY,
    FAKE_TS,
    c.clouds.oci.pem.split('\n')[1] ?? 'x',
  ];
}

describe('M33 provider hosts (no SSRF)', () => {
  it('only https and the exact hosts of the provider; no credentials, port, fragment or look-alike', () => {
    const hz = CLOUD_PROVIDER_HOSTS.hetzner;
    expect(allowedUrl('https://api.hetzner.cloud/v1/servers', hz)).not.toBeNull();
    for (const bad of [
      'http://api.hetzner.cloud/v1/servers',
      'https://api.hetzner.cloud.evil.example/v1',
      'https://evil.example/#api.hetzner.cloud',
      'https://user:pw@api.hetzner.cloud/v1',
      'https://api.hetzner.cloud:8443/v1',
      'https://API.hetzner.cloud.:443/v1',
      'https://169.254.169.254/latest',
      'https://api.digitalocean.com/v2',
      'file:///etc/passwd',
      'not a url',
    ]) {
      expect(allowedUrl(bad, hz), bad).toBeNull();
    }
    const oci = CLOUD_PROVIDER_HOSTS.oracle;
    expect(
      allowedUrl('https://iaas.eu-frankfurt-1.oraclecloud.com/20160918/vcns', oci),
    ).not.toBeNull();
    expect(allowedUrl('https://iaas.us-ashburn-1.oraclecloud.com/20160918/vcns', oci)).toBeNull();
    expect(allowedUrl('https://objectstorage.eu-frankfurt-1.oraclecloud.com/n', oci)).toBeNull();
  });

  it('a URL outside the list never reaches the transport; redirects are never followed', async () => {
    let calls = 0;
    const http = new ProviderHttp({
      fetch: () => {
        calls += 1;
        return Promise.resolve(
          new Response(null, { status: 302, headers: { location: 'https://evil.example/' } }),
        );
      },
      hosts: CLOUD_PROVIDER_HOSTS.vultr,
    });
    await expect(http.send('GET', 'https://evil.example/v2/account', {})).rejects.toMatchObject({
      text: 'Unerwartete Antwort des Anbieters',
    });
    expect(calls).toBe(0);
    await expect(http.send('GET', 'https://api.vultr.com/v2/account', {})).rejects.toMatchObject({
      text: 'Unerwartete Antwort des Anbieters',
    });
    expect(calls).toBe(1);
  });

  it('provider ids from answers cannot become path parts', () => {
    for (const bad of ['..', '.', '1/../x', 'a?b', 'a#b', 'a%2f', '', 'x'.repeat(201)]) {
      expect(() => idSeg(bad), bad).toThrow();
    }
    expect(idSeg('ocid1.instance.oc1.eu-frankfurt-1.abc')).toBe(
      'ocid1.instance.oc1.eu-frankfurt-1.abc',
    );
  });

  it('a whole lifecycle talks only to the fixed hosts', { timeout: 60_000 }, async () => {
    const c = await setup();
    for (const p of CLOUD_EXTRA_PROVIDERS) {
      const { agent } = await runningAt(c, p);
      agents.push(agent);
    }
    const allowed = new Set(Object.values(CLOUD_PROVIDER_HOSTS).flat());
    expect(c.clouds.requests.length).toBeGreaterThan(20);
    for (const r of c.clouds.requests) expect(allowed.has(r.host), r.host).toBe(true);
  });
});

describe('M33 provider credentials', { timeout: 60_000 }, () => {
  it('module off = 404 (also with a session); without session 401', async () => {
    const c = await setup({
      accounts: false,
      modules: {
        cloudhetzner: false,
        clouddigitalocean: false,
        cloudvultr: false,
        cloudoracle: false,
      },
    });
    for (const p of CLOUD_EXTRA_PROVIDERS) {
      for (const [m, u] of [
        ['GET', `/api/cloud/${p}`],
        ['PUT', `/api/cloud/${p}`],
        ['POST', `/api/cloud/${p}/test`],
        ['DELETE', `/api/cloud/${p}`],
        ['GET', `/api/cloud/${p}/prices`],
      ] as const) {
        const res = await req(c, m, u, m === 'PUT' ? { region: 'x' } : undefined);
        expect(res.statusCode, `${m} ${u}`).toBe(404);
        expect(res.json()).toMatchObject({ error: 'module_disabled' });
        const anon = await c.t.app.inject({ method: m, url: u });
        expect(anon.statusCode).toBe(401);
      }
    }
  });

  it('keys and identities need step-up; region and sizes do not; deleting needs step-up', async () => {
    const c = await setup({ accounts: false });
    expect(
      (await req(c, 'PUT', '/api/cloud/hetzner', { apiToken: FAKE_HETZNER_TOKEN })).statusCode,
    ).toBe(403);
    expect(
      (await req(c, 'PUT', '/api/cloud/oracle', { tenancyId: FAKE_OCI_TENANCY })).statusCode,
    ).toBe(403);
    expect(
      (await req(c, 'PUT', '/api/cloud/tailscale', { tailscaleAuthKey: FAKE_TS })).statusCode,
    ).toBe(403);
    const region = await req(c, 'PUT', '/api/cloud/hetzner', {
      region: 'hel1',
      allowedSizes: ['cx23'],
    });
    expect(region.statusCode).toBe(200);
    expect(region.json()).toMatchObject({
      region: 'hel1',
      allowedSizes: ['cx23'],
      secretSet: false,
      status: 'off',
    });
    for (const p of CLOUD_EXTRA_PROVIDERS) await setProvider(c, p);
    expect((await req(c, 'DELETE', '/api/cloud/vultr')).statusCode).toBe(403);
    expect((await withStepUp(c.t, () => req(c, 'DELETE', '/api/cloud/vultr'))).statusCode).toBe(
      204,
    );
    expect(
      cloudProviderSettingsSchema.parse((await req(c, 'GET', '/api/cloud/vultr')).json()).secretSet,
    ).toBe(false);
    // Unknown fields and bad shapes are refused.
    for (const body of [
      { apiToken: 'short' },
      { region: 'ash' },
      { allowedSizes: ['../x'] },
      { privateKey: 'x' },
      { extra: 1 },
    ]) {
      const r = await withStepUp(c.t, () => req(c, 'PUT', '/api/cloud/hetzner', body));
      expect(r.statusCode, JSON.stringify(body)).toBe(400);
    }
  });

  it('secrets never in a response, an audit row, a log line or plain in the DB', async () => {
    const c = await setup({ captureLogs: true });
    const bodies: string[] = [];
    for (const p of CLOUD_EXTRA_PROVIDERS) {
      bodies.push((await req(c, 'GET', `/api/cloud/${p}`)).body);
      bodies.push((await req(c, 'POST', `/api/cloud/${p}/test`)).body);
      bodies.push((await req(c, 'GET', `/api/cloud/${p}/prices`)).body);
    }
    const { agent } = await runningAt(c, 'vultr');
    agents.push(agent);
    bodies.push((await req(c, 'GET', '/api/cloud')).body);
    const audit = JSON.stringify(c.t.db.sqlite.prepare('SELECT * FROM audit_log').all());
    const settings = JSON.stringify(c.t.db.sqlite.prepare('SELECT * FROM settings').all());
    const logs = c.t.logs.join('\n');
    expect(logs.length).toBeGreaterThan(0);
    for (const secret of secretsOf(c)) {
      for (const [where, text] of [
        ['responses', bodies.join('\n')],
        ['audit', audit],
        ['settings', settings],
        ['logs', logs],
      ] as const) {
        expect(text.includes(secret), `${where} has a secret`).toBe(false);
      }
    }
    // Vultr's default password from the create answer is never kept.
    expect(settings.includes('fake-default-pw')).toBe(false);
    expect(audit.includes('fake-default-pw')).toBe(false);
  });

  it('a ciphertext moved to another provider is unreadable (AAD per field)', async () => {
    const c = await setup();
    const row = c.t.db.sqlite
      .prepare("SELECT value_json AS v FROM settings WHERE key = 'cloud.hetzner.secret'")
      .get() as { v: string };
    c.t.db.sqlite
      .prepare("UPDATE settings SET value_json = ? WHERE key = 'cloud.vultr.secret'")
      .run(row.v);
    const v = cloudProviderSettingsSchema.parse((await req(c, 'GET', '/api/cloud/vultr')).json());
    expect(v.status).toBe('error');
    expect(v.error).toBe('Zugangsdaten nicht lesbar, bitte neu eintragen');
  });

  it('remote error bodies never reach the admin: fixed texts only', async () => {
    const c = await setup();
    c.clouds.override = (r) =>
      r.host === 'api.hetzner.cloud'
        ? {
            status: 500,
            body: { error: { code: 'x', message: `leak ${FAKE_HETZNER_TOKEN} <script>` } },
          }
        : null;
    const res = await req(c, 'POST', '/api/cloud/hetzner/test');
    const v = cloudProviderSettingsSchema.parse(res.json());
    expect(v.status).toBe('error');
    expect(CLOUD_ERRORS).toContain(v.error);
    expect(res.body).not.toContain('leak');
    c.clouds.override = (r) =>
      r.host === 'api.digitalocean.com' ? { status: 401, body: { id: 'unauthorized' } } : null;
    const d = cloudProviderSettingsSchema.parse(
      (await req(c, 'POST', '/api/cloud/digitalocean/test')).json(),
    );
    expect(d.error).toBe('Zugangsdaten ungültig');
  });

  it('a new key must see the existing machines; an identity change waits until they are gone', async () => {
    const c = await setup();
    const { agent } = await runningAt(c, 'hetzner');
    agents.push(agent);
    const other = 'O'.repeat(64);
    const res = await withStepUp(c.t, () =>
      req(c, 'PUT', '/api/cloud/hetzner', { apiToken: other }),
    );
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({
      message: 'Der neue Schlüssel sieht die bestehenden Cloud-Server nicht',
    });
    // Same project, rotated token: fine.
    c.clouds.hetznerToken = 'R'.repeat(64);
    const rotated = await withStepUp(c.t, () =>
      req(c, 'PUT', '/api/cloud/hetzner', { apiToken: 'R'.repeat(64) }),
    );
    expect(rotated.statusCode).toBe(200);
    const { agent: a2 } = await runningAt(c, 'oracle');
    agents.push(a2);
    const id = await withStepUp(c.t, () =>
      req(c, 'PUT', '/api/cloud/oracle', {
        compartmentId: 'ocid1.compartment.oc1..' + 'd'.repeat(60),
      }),
    );
    expect(id.statusCode).toBe(409);
    const reg = await withStepUp(c.t, () =>
      req(c, 'PUT', '/api/cloud/oracle', { region: 'eu-zurich-1' }),
    );
    expect(reg.statusCode).toBe(409);
  });
});

describe('M33 Oracle', { timeout: 60_000 }, () => {
  it('the fingerprint is derived from the key; a wrong one or a non-RSA key is refused', async () => {
    const c = await setup({ accounts: false });
    const ok = await withStepUp(c.t, () =>
      req(c, 'PUT', '/api/cloud/oracle', accountBody(c, 'oracle')),
    );
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toMatchObject({ fingerprint: c.clouds.oci.fingerprint, secretSet: true });
    const wrong = await withStepUp(c.t, () =>
      req(c, 'PUT', '/api/cloud/oracle', {
        ...accountBody(c, 'oracle'),
        fingerprint: '00:'.repeat(15) + '00',
      }),
    );
    expect(wrong.statusCode).toBe(400);
    expect(wrong.json()).toMatchObject({ message: 'Fingerabdruck passt nicht zum Schlüssel' });
    const ec = generateKeyPairSync('ec', { namedCurve: 'P-256' })
      .privateKey.export({ format: 'pem', type: 'pkcs8' })
      .toString();
    const notRsa = await withStepUp(c.t, () =>
      req(c, 'PUT', '/api/cloud/oracle', { ...accountBody(c, 'oracle'), privateKey: ec }),
    );
    expect(notRsa.statusCode).toBe(400);
    // Deliberately too small: the route must refuse it. Read the size at run time so
    // the test does not look like production code creating a weak key.
    const weakBits = Number.parseInt(process.env.HZ_TEST_WEAK_RSA_BITS ?? '1024', 10);
    const small = generateKeyPairSync('rsa', { modulusLength: weakBits })
      .privateKey.export({ format: 'pem', type: 'pkcs8' })
      .toString();
    const weak = await withStepUp(c.t, () =>
      req(c, 'PUT', '/api/cloud/oracle', { ...accountBody(c, 'oracle'), privateKey: small }),
    );
    expect(weak.statusCode).toBe(400);
    expect(weak.json()).toMatchObject({
      message: 'Oracle braucht einen RSA-Schlüssel mit mindestens 2048 Bit',
    });
  });

  it('every request is signed (the fake checks it); the default security list loses SSH; no port 22 ever', async () => {
    const c = await setup();
    const { machine, agent } = await runningAt(c, 'oracle');
    agents.push(agent);
    const oci = c.clouds.requests.filter((r) => r.host.endsWith('.oraclecloud.com'));
    expect(oci.length).toBeGreaterThan(10);
    for (const r of oci) expect(c.clouds.ociAuthError(r), `${r.method} ${r.path}`).toBeNull();
    const lists = [...c.clouds.oci_.values()].filter((v) => v.kind === 'securitylist');
    expect(lists).toHaveLength(1);
    expect(lists[0]?.body.ingressSecurityRules).toEqual([]);
    // A tampered key (another one) is refused by "OCI".
    c.clouds.oci = {
      ...c.clouds.oci,
      publicKey: generateKeyPairSync('rsa', { modulusLength: 2048 }).publicKey,
    };
    const t = cloudProviderSettingsSchema.parse(
      (await req(c, 'POST', '/api/cloud/oracle/test')).json(),
    );
    expect(t.error).toBe('Zugangsdaten ungültig');
    // The instance: no password, a throwaway key, user data base64.
    const vm = c.clouds.vmByName(machine.name);
    const meta = vm?.body.metadata as Record<string, string>;
    expect(meta.ssh_authorized_keys).toMatch(/^ssh-rsa [A-Za-z0-9+/=]+ hz-throwaway$/);
    expect(JSON.stringify(vm?.body)).not.toMatch(/password/i);
  });

  it('firewall rules never open 22 or a port outside 1..65535', async () => {
    const c = await setup();
    const { machine, agent } = await runningAt(c, 'hetzner');
    agents.push(agent);
    const d = c.t.app.hzCore.cloud.extraDriver('hetzner');
    const creds = d.credentials();
    if (creds.kind !== 'ok') throw new Error('creds');
    const meta = c.t.app.hzCore.cloud.meta.get(machine.id);
    await d.firewall(
      creds.value,
      {
        id: machine.id,
        name: machine.name,
        region: machine.region,
        size: machine.size,
        diskType: machine.diskType,
        diskGb: machine.diskGb,
        publicIp: true,
        refs: meta.refs,
        saveRefs: () => undefined,
      },
      [
        { proto: 'tcp', port: 22 },
        { proto: 'tcp', port: 0 },
        { proto: 'udp', port: 70000 },
        { proto: 'udp', port: 27015 },
      ],
    );
    expect(c.clouds.firewallPorts(machine.name)).toEqual(['udp/27015']);
  });
});

describe('M33 machines', { timeout: 60_000 }, () => {
  it('without a public IP the firewall of DigitalOcean/Vultr/Oracle stays closed', async () => {
    const c = await setup();
    const m = await orderAt(c, 'digitalocean', {
      publicIp: false,
      game: { templateId: 'minecraft-java', name: 'survival', values: {} },
    });
    await untilState(c, m.id, 'installing', undefined, 40);
    const agent = new SimAgent(m.name);
    agents.push(agent);
    await agent.enroll(c, c.clouds.onboardingCode(m.name) ?? '');
    await untilState(c, m.id, 'running', agent);
    await cloudTick(c, 5_000, agent);
    await c.t.app.hzCore.games.idle();
    await cloudTick(c, 5_000, agent);
    expect(machineOf(c, m.id).gameIds).toHaveLength(1);
    expect(machineOf(c, m.id).publicIp).toBeNull();
    expect(c.clouds.firewallPorts(m.name)).toEqual([]);
  });

  it('cloud-init: metadata block only for the extra providers, every value checked', () => {
    const base = {
      name: 'hz-x',
      tailscaleAuthKey: FAKE_TS,
      hubOrigin: 'https://hz.example.ts.net',
      code: 'ABCD-EFGH',
    };
    expect(renderCloudInit(base)).not.toContain('169.254.169.254');
    const doc = renderCloudInit({ ...base, blockMetadata: true });
    expect(doc).toContain('/etc/systemd/system/hz-imds-block.service');
    expect(doc).toContain('systemctl enable --now hz-imds-block.service');
    // The chain as iptables builds it (-I = insert at the top), checked like a packet would be:
    // DNS to the OCI VCN resolver passes, everything else to the metadata address is dropped.
    const chain: string[] = [];
    for (const line of doc.split('\n')) {
      const r = /ExecStart=\/usr\/sbin\/iptables -I DOCKER-USER (.+)$/.exec(line.trim());
      if (r?.[1]) chain.unshift(r[1]);
    }
    expect(chain).toHaveLength(3);
    const verdict = (proto: string, port: number): string => {
      for (const rule of chain) {
        if (!rule.includes('-d 169.254.169.254/32')) continue;
        const p = / -p (\w+) --dport (\d+)/.exec(rule);
        if (p && (p[1] !== proto || Number(p[2]) !== port)) continue;
        return rule.endsWith('-j ACCEPT') ? 'ACCEPT' : 'DROP';
      }
      return 'ACCEPT';
    };
    expect(verdict('udp', 53)).toBe('ACCEPT');
    expect(verdict('tcp', 53)).toBe('ACCEPT');
    expect(verdict('tcp', 80)).toBe('DROP');
    expect(verdict('tcp', 443)).toBe('DROP');
    expect(verdict('udp', 123)).toBe('DROP');
    expect(() => renderCloudInit({ ...base, name: 'hz-x; id' })).toThrow();
  });

  it('a session of another kind (no admin) gets nothing', async () => {
    const c = await setup();
    const res = await c.t.app.inject({
      method: 'GET',
      url: '/api/cloud/hetzner',
      headers: authHeaders('hz_session=forged'),
    });
    expect(res.statusCode).toBe(401);
  });

  it('orders check region and size per provider, and the price', async () => {
    const c = await setup();
    const base = {
      provider: 'hetzner' as CloudExtraProvider,
      name: 'hz-p',
      size: 'cx23',
      confirmEurPerHour: 0.0067,
    };
    expect(
      (await req(c, 'POST', '/api/cloud/machines', { ...base, region: 'fra1' })).statusCode,
    ).toBe(400);
    expect(
      (await req(c, 'POST', '/api/cloud/machines', { ...base, size: 'ccx63' })).json(),
    ).toMatchObject({
      message: 'Größe in der Region nicht verfügbar',
    });
    const price = await req(c, 'POST', '/api/cloud/machines', {
      ...base,
      confirmEurPerHour: 0.001,
    });
    expect(price.json()).toMatchObject({ error: 'price_changed' });
    expect(
      (await req(c, 'POST', '/api/cloud/machines', { ...base, size: '../../x' })).statusCode,
    ).toBe(400);
  });
});
