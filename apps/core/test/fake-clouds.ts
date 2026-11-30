import { createHash, createVerify, generateKeyPairSync, type KeyObject } from 'node:crypto';

/**
 * M33: in-process stand-ins for the Hetzner Cloud, DigitalOcean, Vultr and OCI APIs the
 * cloud module uses. Paths and shapes follow the real APIs. The core talks to them through
 * AppDeps.cloudFetch with the real fixed hosts (recorded); no request ever leaves the
 * process. OCI requests must carry a valid HTTP signature of the test key.
 */

// Split so secret scanners stay quiet; test values only.
export const FAKE_HETZNER_TOKEN = ['hz', 'fake', 'token'].join('') + 'x'.repeat(53);
export const FAKE_DO_TOKEN = 'dop_v1_' + 'f'.repeat(64);
export const FAKE_VULTR_KEY = ['VULTR', 'FAKE'].join('') + 'X'.repeat(27);
export const FAKE_OCI_TENANCY = 'ocid1.tenancy.oc1..' + 'a'.repeat(60);
export const FAKE_OCI_USER = 'ocid1.user.oc1..' + 'b'.repeat(60);
export const FAKE_OCI_COMPARTMENT = 'ocid1.compartment.oc1..' + 'c'.repeat(60);

/** A fresh RSA key per run (nothing key-like is committed). */
export function ociTestKey(): { pem: string; publicKey: KeyObject; fingerprint: string } {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const pem = privateKey.export({ format: 'pem', type: 'pkcs8' }).toString();
  const der = publicKey.export({ format: 'der', type: 'spki' });
  const fingerprint = (createHash('md5').update(der).digest('hex').match(/../g) ?? []).join(':');
  return { pem, publicKey, fingerprint };
}

export interface FakeCloudRequest {
  method: string;
  host: string;
  path: string;
  query: URLSearchParams;
  /** Raw query string as sent ("?a=b"), as signed. */
  search: string;
  headers: Record<string, string>;
  body: string;
}

export interface FakeVm {
  provider: 'hetzner' | 'digitalocean' | 'vultr' | 'oracle';
  id: string;
  name: string;
  size: string;
  region: string;
  status: 'creating' | 'running' | 'off' | 'stopping' | 'starting';
  /** Polls left until it is running after create/start. */
  polls: number;
  userData: string;
  body: Record<string, unknown>;
  /** Created outside the Zentrale (same name as ours, no machine tag). */
  foreign?: boolean;
}

type Labels = Record<string, string>;

/** Hetzner `label_selector=k==v` (only the form the drivers send). */
function selects(sel: string | null, labels: Labels | undefined): boolean {
  if (!sel) return true;
  const [k, v] = sel.split('==');
  return !!k && labels?.[k] === v;
}

interface Reply {
  status: number;
  body?: unknown;
}

const json = (status: number, body?: unknown): Reply => ({
  status,
  ...(body !== undefined ? { body } : {}),
});

let seq = 1000;
const nextId = (): number => ++seq;
const uuid = (): string => {
  const h = createHash('sha256').update(String(nextId())).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
};
const ocid = (kind: string, region: string): string =>
  `ocid1.${kind}.oc1.${region}.${createHash('sha256').update(String(nextId())).digest('hex').slice(0, 40)}`;

export class FakeClouds {
  hetznerToken = FAKE_HETZNER_TOKEN;
  doToken = FAKE_DO_TOKEN;
  vultrKey = FAKE_VULTR_KEY;
  oci = ociTestKey();
  /** GETs a new VM stays "creating" (Hetzner initializing, DO new, Vultr pending, OCI PROVISIONING). */
  createPolls = 0;
  /** Test hook: answer a request differently. */
  override: ((req: FakeCloudRequest) => Reply | null) | null = null;
  /** Called after a power change (tests reconnect or close the simulated agent). */
  onPower: ((vm: FakeVm, state: 'running' | 'off') => void) | null = null;

  readonly requests: FakeCloudRequest[] = [];
  readonly vms = new Map<string, FakeVm>();
  /** firewall id -> { name, rules (as "tcp/25565"), attached vm ids } */
  readonly firewalls = new Map<
    string,
    { provider: string; name: string; rules: string[]; tag?: string; labels?: Labels }
  >();
  readonly sshKeys = new Map<
    string,
    { provider: string; name: string; key: string; labels?: Labels }
  >();
  /** OCI network resources: id -> { kind, displayName, state, body } */
  readonly oci_ = new Map<
    string,
    { kind: string; displayName: string; state: string; body: Record<string, unknown> }
  >();

  readonly fetch = async (url: string, init: RequestInit): Promise<Response> => {
    const u = new URL(url);
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries((init.headers ?? {}) as Record<string, string>))
      headers[k.toLowerCase()] = v;
    const req: FakeCloudRequest = {
      method: init.method ?? 'GET',
      host: u.host,
      path: u.pathname,
      query: u.searchParams,
      search: u.search,
      headers,
      body: typeof init.body === 'string' ? init.body : '',
    };
    this.requests.push(req);
    const r = this.override?.(req) ?? this.route(req, u);
    const text =
      r.body === undefined ? '' : typeof r.body === 'string' ? r.body : JSON.stringify(r.body);
    return new Response(r.status === 204 ? null : text, {
      status: r.status,
      headers: { 'content-type': 'application/json' },
    });
  };

  private route(req: FakeCloudRequest, u: URL): Reply {
    if (u.protocol !== 'https:') return json(400);
    if (u.host === 'api.hetzner.cloud') return this.hetzner(req);
    if (u.host === 'api.digitalocean.com') return this.digitalocean(req);
    if (u.host === 'api.vultr.com') return this.vultr(req);
    if (/^(iaas|identity)\.[a-z0-9-]+\.oraclecloud\.com$/.test(u.host)) return this.oracle(req, u);
    return json(404);
  }

  vmByName(name: string): FakeVm | undefined {
    return [...this.vms.values()].find((v) => v.name === name && !v.foreign);
  }

  /**
   * A VM, firewall, SSH key (and for OCI the network) with our names but without the
   * machine tag, as if someone made them by hand. Returns the ids to check afterwards.
   */
  addForeign(provider: FakeVm['provider'], name: string, region: string): string[] {
    const res = `hz-${name}`;
    const ids: string[] = [];
    const vmId =
      provider === 'vultr'
        ? uuid()
        : provider === 'oracle'
          ? ocid('instance', region)
          : String(nextId());
    this.vms.set(vmId, {
      provider,
      id: vmId,
      name,
      size: 'x',
      region,
      status: 'running',
      polls: 0,
      userData: '',
      body: { tags: ['hz'], labels: { hz: 'cloud' }, freeformTags: { hz: 'cloud' } },
      foreign: true,
    });
    ids.push(vmId);
    if (provider === 'oracle') {
      for (const kind of ['vcn', 'internetgateway', 'networksecuritygroup', 'subnet']) {
        const id = ocid(kind, region);
        this.oci_.set(id, {
          kind,
          displayName: res,
          state: 'AVAILABLE',
          body: { freeformTags: { hz: 'cloud' } },
        });
        ids.push(id);
      }
      return ids;
    }
    const fw = provider === 'digitalocean' || provider === 'vultr' ? uuid() : String(nextId());
    this.firewalls.set(fw, {
      provider,
      name: res,
      rules: ['tcp/22'],
      labels: { hz: 'cloud' },
      tag: 'hz',
    });
    const key = provider === 'vultr' ? uuid() : String(nextId());
    this.sshKeys.set(key, { provider, name: res, key: 'ssh-rsa foreign', labels: { hz: 'cloud' } });
    ids.push(fw, key);
    return ids;
  }

  /** Which of these ids still exist (VMs, firewalls, keys, OCI resources). */
  existing(ids: readonly string[]): string[] {
    return ids.filter(
      (id) =>
        this.vms.has(id) || this.firewalls.has(id) || this.sshKeys.has(id) || this.oci_.has(id),
    );
  }

  onboardingCode(name: string): string | null {
    const vm = this.vmByName(name);
    if (!vm) return null;
    const doc = vm.userData.startsWith('#cloud-config')
      ? vm.userData
      : Buffer.from(vm.userData, 'base64').toString('utf8');
    return /sh -s -- ([2-9A-HJKMNP-Z]{4}-[2-9A-HJKMNP-Z]{4})/.exec(doc)?.[1] ?? null;
  }

  cloudInit(name: string): string {
    const vm = this.vmByName(name);
    if (!vm) return '';
    return vm.userData.startsWith('#cloud-config')
      ? vm.userData
      : Buffer.from(vm.userData, 'base64').toString('utf8');
  }

  firewallPorts(name: string): string[] {
    const fw = [...this.firewalls.values()].find((f) => f.name === `hz-${name}`);
    return fw ? [...fw.rules].sort() : [];
  }

  private tick(vm: FakeVm): void {
    if (vm.status === 'creating' || vm.status === 'starting') {
      if (vm.polls > 0) vm.polls -= 1;
      else {
        vm.status = 'running';
        this.onPower?.(vm, 'running');
      }
    } else if (vm.status === 'stopping') {
      vm.status = 'off';
      this.onPower?.(vm, 'off');
    }
  }

  private body(req: FakeCloudRequest): Record<string, unknown> {
    try {
      return JSON.parse(req.body || '{}') as Record<string, unknown>;
    } catch {
      return {};
    }
  }

  // ---- Hetzner ---------------------------------------------------------------------

  private hetzner(req: FakeCloudRequest): Reply {
    if (req.headers.authorization !== `Bearer ${this.hetznerToken}`) {
      return json(401, { error: { code: 'unauthorized', message: 'unable to authenticate' } });
    }
    const p = req.path.replace(/^\/v1/, '');
    const b = this.body(req);
    const name = req.query.get('name');
    let m: RegExpExecArray | null;
    if (p === '/server_types' && req.method === 'GET') {
      const t = (
        n: string,
        cores: number,
        mem: number,
        hour: string,
        month: string,
        arch = 'x86',
      ) => ({
        name: n,
        cores,
        memory: mem,
        cpu_type: 'shared',
        architecture: arch,
        deprecation: null,
        prices: ['fsn1', 'nbg1', 'hel1'].map((location) => ({
          location,
          price_hourly: { net: hour, gross: hour },
          price_monthly: { net: month, gross: month },
        })),
      });
      return json(200, {
        server_types: [
          t('cx23', 2, 4, '0.0060000000', '3.4900000000'),
          t('cx33', 4, 8, '0.0090000000', '5.4900000000'),
          t('cax11', 2, 4, '0.0050000000', '3.2900000000', 'arm'),
          t('ccx63', 48, 192, '0.9000000000', '500.0000000000'),
        ],
      });
    }
    const sel = req.query.get('label_selector');
    if (p === '/servers' && req.method === 'GET') {
      const list = [...this.vms.values()].filter(
        (v) =>
          v.provider === 'hetzner' &&
          (!name || v.name === name) &&
          selects(sel, v.body.labels as Labels | undefined),
      );
      return json(200, { servers: list.map((v) => this.hzServer(v)) });
    }
    if (p === '/servers' && req.method === 'POST') {
      const id = String(nextId());
      const vm: FakeVm = {
        provider: 'hetzner',
        id,
        name: String(b.name),
        size: String(b.server_type),
        region: String(b.location),
        status: 'creating',
        polls: this.createPolls,
        userData: String(b.user_data ?? ''),
        body: b,
      };
      this.vms.set(id, vm);
      return json(201, { server: this.hzServer(vm), root_password: null });
    }
    if ((m = /^\/servers\/(\d+)$/.exec(p))) {
      const vm = this.vms.get(m[1] ?? '');
      if (!vm) return json(404, { error: { code: 'not_found' } });
      if (req.method === 'DELETE') {
        this.vms.delete(vm.id);
        return json(200, { action: { id: nextId() } });
      }
      this.tick(vm);
      return json(200, { server: this.hzServer(vm) });
    }
    if ((m = /^\/servers\/(\d+)\/actions\/(poweron|shutdown|poweroff)$/.exec(p))) {
      const vm = this.vms.get(m[1] ?? '');
      if (!vm) return json(404, { error: { code: 'not_found' } });
      vm.status = m[2] === 'poweron' ? 'starting' : 'stopping';
      return json(201, { action: { id: nextId() } });
    }
    for (const kind of ['firewalls', 'ssh_keys'] as const) {
      const one = kind === 'firewalls' ? 'firewall' : 'ssh_key';
      if (p === `/${kind}` && req.method === 'GET') {
        const src = kind === 'firewalls' ? this.firewalls : this.sshKeys;
        const list = [...src.entries()].filter(
          ([, v]) =>
            v.provider === 'hetzner' && (!name || v.name === name) && selects(sel, v.labels),
        );
        return json(200, {
          [kind]: list.map(([id, v]) => ({ id: Number(id), name: v.name, labels: v.labels ?? {} })),
        });
      }
      if (p === `/${kind}` && req.method === 'POST') {
        const id = String(nextId());
        const labels = (b.labels ?? {}) as Labels;
        if (kind === 'firewalls')
          this.firewalls.set(id, { provider: 'hetzner', name: String(b.name), rules: [], labels });
        else
          this.sshKeys.set(id, {
            provider: 'hetzner',
            name: String(b.name),
            key: String(b.public_key),
            labels,
          });
        return json(201, { [one]: { id: Number(id), name: b.name } });
      }
      if ((m = new RegExp(`^/${kind}/(\\d+)$`).exec(p)) && req.method === 'DELETE') {
        const id = m[1] ?? '';
        if (kind === 'firewalls') {
          const attached = [...this.vms.values()].some(
            (v) => v.provider === 'hetzner' && JSON.stringify(v.body.firewalls ?? []).includes(id),
          );
          if (attached) return json(422, { error: { code: 'resource_in_use' } });
          return this.firewalls.delete(id)
            ? json(204)
            : json(404, { error: { code: 'not_found' } });
        }
        return this.sshKeys.delete(id) ? json(204) : json(404, { error: { code: 'not_found' } });
      }
    }
    if ((m = /^\/firewalls\/(\d+)\/actions\/set_rules$/.exec(p))) {
      const fw = this.firewalls.get(m[1] ?? '');
      if (!fw) return json(404, { error: { code: 'not_found' } });
      const rules = (b.rules ?? []) as { direction: string; protocol: string; port: string }[];
      fw.rules = rules.filter((r) => r.direction === 'in').map((r) => `${r.protocol}/${r.port}`);
      return json(201, { actions: [] });
    }
    return json(404, { error: { code: 'not_found' } });
  }

  private hzServer(v: FakeVm) {
    const status = {
      creating: 'initializing',
      running: 'running',
      off: 'off',
      stopping: 'stopping',
      starting: 'starting',
    }[v.status];
    const ipv4 =
      (v.body.public_net as { enable_ipv4?: boolean } | undefined)?.enable_ipv4 === false
        ? null
        : { ip: '203.0.113.10' };
    return {
      id: Number(v.id),
      name: v.name,
      status,
      public_net: { ipv4 },
      labels: (v.body.labels ?? {}) as Labels,
    };
  }

  // ---- DigitalOcean ----------------------------------------------------------------

  private digitalocean(req: FakeCloudRequest): Reply {
    if (req.headers.authorization !== `Bearer ${this.doToken}`) {
      return json(401, { id: 'unauthorized', message: 'Unable to authenticate you.' });
    }
    const p = req.path.replace(/^\/v2/, '');
    const b = this.body(req);
    let m: RegExpExecArray | null;
    if (p === '/account') return json(200, { account: { status: 'active' } });
    if (p === '/sizes') {
      const s = (slug: string, vcpus: number, mem: number, hourly: number, monthly: number) => ({
        slug,
        vcpus,
        memory: mem,
        price_hourly: hourly,
        price_monthly: monthly,
        regions: ['fra1', 'ams3'],
        available: true,
      });
      return json(200, {
        sizes: [
          s('s-2vcpu-4gb', 2, 4096, 0.03571, 24),
          s('s-4vcpu-8gb', 4, 8192, 0.07143, 48),
          s('gd-40vcpu-160gb', 40, 163840, 3.5, 2000),
        ],
      });
    }
    if (p === '/droplets' && req.method === 'GET') {
      const name = req.query.get('name');
      const tag = req.query.get('tag_name');
      const list = [...this.vms.values()].filter(
        (v) =>
          v.provider === 'digitalocean' &&
          (!name || v.name === name) &&
          (!tag || ((v.body.tags ?? []) as string[]).includes(tag)),
      );
      return json(200, { droplets: list.map((v) => this.doDroplet(v)) });
    }
    if (p === '/droplets' && req.method === 'POST') {
      const id = String(nextId());
      const vm: FakeVm = {
        provider: 'digitalocean',
        id,
        name: String(b.name),
        size: String(b.size),
        region: String(b.region),
        status: 'creating',
        polls: this.createPolls,
        userData: String(b.user_data ?? ''),
        body: b,
      };
      this.vms.set(id, vm);
      return json(202, { droplet: this.doDroplet(vm) });
    }
    if ((m = /^\/droplets\/(\d+)$/.exec(p))) {
      const vm = this.vms.get(m[1] ?? '');
      if (!vm) return json(404, { id: 'not_found' });
      if (req.method === 'DELETE') {
        this.vms.delete(vm.id);
        return json(204);
      }
      this.tick(vm);
      return json(200, { droplet: this.doDroplet(vm) });
    }
    if ((m = /^\/droplets\/(\d+)\/actions$/.exec(p))) {
      const vm = this.vms.get(m[1] ?? '');
      if (!vm) return json(404, { id: 'not_found' });
      vm.status = b.type === 'power_on' ? 'starting' : 'stopping';
      return json(201, { action: { id: nextId() } });
    }
    if (p === '/account/keys' && req.method === 'GET') {
      const list = [...this.sshKeys.entries()].filter(([, v]) => v.provider === 'digitalocean');
      return json(200, { ssh_keys: list.map(([id, v]) => ({ id: Number(id), name: v.name })) });
    }
    if (p === '/account/keys' && req.method === 'POST') {
      const id = String(nextId());
      this.sshKeys.set(id, {
        provider: 'digitalocean',
        name: String(b.name),
        key: String(b.public_key),
      });
      return json(201, { ssh_key: { id: Number(id) } });
    }
    if ((m = /^\/account\/keys\/(\d+)$/.exec(p)) && req.method === 'DELETE') {
      return this.sshKeys.delete(m[1] ?? '') ? json(204) : json(404, { id: 'not_found' });
    }
    if (p === '/firewalls' && req.method === 'GET') {
      const list = [...this.firewalls.entries()].filter(([, v]) => v.provider === 'digitalocean');
      return json(200, {
        firewalls: list.map(([id, v]) => ({ id, name: v.name, tags: v.tag ? [v.tag] : [] })),
      });
    }
    if (p === '/firewalls' && req.method === 'POST') {
      const id = uuid();
      this.firewalls.set(id, {
        provider: 'digitalocean',
        name: String(b.name),
        rules: this.doRules(b),
        tag: String((b.tags as string[])[0]),
      });
      return json(202, { firewall: { id } });
    }
    if ((m = /^\/firewalls\/([0-9a-f-]{36})$/.exec(p))) {
      const fw = this.firewalls.get(m[1] ?? '');
      if (!fw) return json(404, { id: 'not_found' });
      if (req.method === 'DELETE') {
        this.firewalls.delete(m[1] ?? '');
        return json(204);
      }
      fw.rules = this.doRules(b);
      return json(200, { firewall: { id: m[1] } });
    }
    return json(404, { id: 'not_found' });
  }

  private doRules(b: Record<string, unknown>): string[] {
    return ((b.inbound_rules ?? []) as { protocol: string; ports: string }[]).map(
      (r) => `${r.protocol}/${r.ports}`,
    );
  }

  private doDroplet(v: FakeVm) {
    const status = {
      creating: 'new',
      running: 'active',
      off: 'off',
      stopping: 'active',
      starting: 'new',
    }[v.status];
    return {
      id: Number(v.id),
      name: v.name,
      status,
      tags: (v.body.tags ?? []) as string[],
      networks: {
        v4: [
          { ip_address: '203.0.113.20', type: 'public' },
          { ip_address: '10.0.0.2', type: 'private' },
        ],
      },
    };
  }

  // ---- Vultr -----------------------------------------------------------------------

  private vultr(req: FakeCloudRequest): Reply {
    const p = req.path.replace(/^\/v2/, '');
    const b = this.body(req);
    let m: RegExpExecArray | null;
    if (p === '/plans') {
      const plan = (id: string, vcpu: number, ram: number, monthly: number, hourly: number) => ({
        id,
        vcpu_count: vcpu,
        ram,
        monthly_cost: monthly,
        hourly_cost: hourly,
        type: 'vc2',
        locations: ['fra', 'ams'],
      });
      return json(200, {
        plans: [plan('vc2-2c-4gb', 2, 4096, 20, 0.03), plan('vc2-4c-8gb', 4, 8192, 40, 0.06)],
      });
    }
    if (req.headers.authorization !== `Bearer ${this.vultrKey}`)
      return json(401, { error: 'Invalid API token.' });
    if (p === '/account') return json(200, { account: { name: 'x' } });
    if (p === '/os') {
      return json(200, {
        os: [
          { id: 1743, name: 'Ubuntu 22.04 LTS x64', arch: 'x64', family: 'ubuntu' },
          { id: 2284, name: 'Ubuntu 24.04 LTS x64', arch: 'x64', family: 'ubuntu' },
          { id: 2285, name: 'Ubuntu 24.04 LTS arm64', arch: 'arm64', family: 'ubuntu' },
        ],
      });
    }
    if (p === '/instances' && req.method === 'GET') {
      const label = req.query.get('label');
      const tag = req.query.get('tag');
      const list = [...this.vms.values()].filter(
        (v) =>
          v.provider === 'vultr' &&
          (!label || v.name === label) &&
          (!tag || ((v.body.tags ?? []) as string[]).includes(tag)),
      );
      return json(200, { instances: list.map((v) => this.vuInstance(v)) });
    }
    if (p === '/instances' && req.method === 'POST') {
      const id = uuid();
      const vm: FakeVm = {
        provider: 'vultr',
        id,
        name: String(b.label),
        size: String(b.plan),
        region: String(b.region),
        status: 'creating',
        polls: this.createPolls,
        userData: String(b.user_data ?? ''),
        body: b,
      };
      this.vms.set(id, vm);
      return json(202, {
        instance: { ...this.vuInstance(vm), default_password: 'fake-default-pw-' + 'q'.repeat(6) },
      });
    }
    if ((m = /^\/instances\/([0-9a-f-]{36})$/.exec(p))) {
      const vm = this.vms.get(m[1] ?? '');
      if (!vm) return json(404, { error: 'Not found' });
      if (req.method === 'DELETE') {
        this.vms.delete(vm.id);
        return json(204);
      }
      this.tick(vm);
      return json(200, { instance: this.vuInstance(vm) });
    }
    if ((m = /^\/instances\/([0-9a-f-]{36})\/(start|halt)$/.exec(p))) {
      const vm = this.vms.get(m[1] ?? '');
      if (!vm) return json(404, { error: 'Not found' });
      vm.status = m[2] === 'start' ? 'starting' : 'stopping';
      return json(204);
    }
    if (p === '/ssh-keys' && req.method === 'GET') {
      const list = [...this.sshKeys.entries()].filter(([, v]) => v.provider === 'vultr');
      return json(200, { ssh_keys: list.map(([id, v]) => ({ id, name: v.name })) });
    }
    if (p === '/ssh-keys' && req.method === 'POST') {
      const id = uuid();
      this.sshKeys.set(id, { provider: 'vultr', name: String(b.name), key: String(b.ssh_key) });
      return json(201, { ssh_key: { id } });
    }
    if ((m = /^\/ssh-keys\/([0-9a-f-]{36})$/.exec(p)) && req.method === 'DELETE') {
      return this.sshKeys.delete(m[1] ?? '') ? json(204) : json(404, { error: 'Not found' });
    }
    if (p === '/firewalls' && req.method === 'GET') {
      const list = [...this.firewalls.entries()].filter(([, v]) => v.provider === 'vultr');
      return json(200, { firewall_groups: list.map(([id, v]) => ({ id, description: v.name })) });
    }
    if (p === '/firewalls' && req.method === 'POST') {
      const id = uuid();
      this.firewalls.set(id, { provider: 'vultr', name: String(b.description), rules: [] });
      return json(201, { firewall_group: { id } });
    }
    if ((m = /^\/firewalls\/([0-9a-f-]{36})$/.exec(p)) && req.method === 'DELETE') {
      const id = m[1] ?? '';
      const attached = [...this.vms.values()].some((v) => v.body.firewall_group_id === id);
      if (attached) return json(400, { error: 'Firewall group is in use' });
      return this.firewalls.delete(id) ? json(204) : json(404, { error: 'Not found' });
    }
    if ((m = /^\/firewalls\/([0-9a-f-]{36})\/rules$/.exec(p))) {
      const fw = this.firewalls.get(m[1] ?? '');
      if (!fw) return json(404, { error: 'Not found' });
      if (req.method === 'GET') {
        return json(200, {
          firewall_rules: fw.rules.map((r, i) => {
            const [ip, proto, port] = r.split('/');
            return {
              id: i + 1,
              ip_type: ip,
              protocol: proto,
              port,
              subnet: ip === 'v4' ? '0.0.0.0' : '::',
              subnet_size: 0,
            };
          }),
        });
      }
      fw.rules.push(`${String(b.ip_type)}/${String(b.protocol)}/${String(b.port)}`);
      return json(201, { firewall_rule: { id: fw.rules.length } });
    }
    if ((m = /^\/firewalls\/([0-9a-f-]{36})\/rules\/(\d+)$/.exec(p)) && req.method === 'DELETE') {
      const fw = this.firewalls.get(m[1] ?? '');
      if (!fw) return json(404, { error: 'Not found' });
      fw.rules.splice(Number(m[2]) - 1, 1);
      return json(204);
    }
    return json(404, { error: 'Not found' });
  }

  private vuInstance(v: FakeVm) {
    return {
      id: v.id,
      label: v.name,
      tags: (v.body.tags ?? []) as string[],
      status: v.status === 'creating' ? 'pending' : 'active',
      power_status:
        v.status === 'off'
          ? 'stopped'
          : v.status === 'running' || v.status === 'stopping'
            ? 'running'
            : 'stopped',
      main_ip: v.status === 'creating' ? '0.0.0.0' : '203.0.113.30',
    };
  }

  /** Vultr firewall rules as tcp/25565 (both IP versions merged). */
  vultrPorts(name: string): string[] {
    const fw = this.firewalls.get(String(this.vmByName(name)?.body.firewall_group_id ?? ''));
    return [...new Set((fw?.rules ?? []).map((r) => r.split('/').slice(1).join('/')))].sort();
  }

  // ---- OCI -------------------------------------------------------------------------

  /** Checks the HTTP signature like OCI does; null when it is valid. */
  ociAuthError(req: FakeCloudRequest): string | null {
    const auth = req.headers.authorization ?? '';
    const m =
      /^Signature version="1",keyId="([^"]+)",algorithm="rsa-sha256",headers="([^"]+)",signature="([^"]+)"$/.exec(
        auth,
      );
    if (!m) return 'no signature';
    const [, keyId, names, sig] = m;
    if (keyId !== `${FAKE_OCI_TENANCY}/${FAKE_OCI_USER}/${this.oci.fingerprint}`) return 'key id';
    const list = (names ?? '').split(' ');
    const must = ['date', '(request-target)', 'host'];
    if (req.method === 'POST' || req.method === 'PUT')
      must.push('content-length', 'content-type', 'x-content-sha256');
    if (must.some((h) => !list.includes(h))) return 'headers';
    const target = `${req.method.toLowerCase()} ${req.path}${req.search}`;
    if (list.includes('x-content-sha256')) {
      const sha = createHash('sha256').update(req.body, 'utf8').digest('base64');
      if (req.headers['x-content-sha256'] !== sha) return 'body hash';
    }
    // Host and Content-Length are the ones on the wire (set by fetch).
    const value = (h: string): string => {
      if (h === '(request-target)') return target;
      if (h === 'host') return req.host;
      if (h === 'content-length') return String(Buffer.byteLength(req.body, 'utf8'));
      return req.headers[h] ?? '';
    };
    const signing = list.map((h) => `${h}: ${value(h)}`).join('\n');
    const ok = createVerify('RSA-SHA256')
      .update(signing)
      .verify(this.oci.publicKey, sig ?? '', 'base64');
    return ok ? null : 'signature';
  }

  private oracle(req: FakeCloudRequest, u: URL): Reply {
    const err = this.ociAuthError(req);
    if (err) return json(401, { code: 'NotAuthenticated', message: `fake: ${err}` });
    const region = u.host.split('.')[1] ?? '';
    const p = req.path.replace(/^\/20160918/, '');
    const b = this.body(req);
    let m: RegExpExecArray | null;
    if (u.host.startsWith('identity.')) {
      if (p === '/availabilityDomains')
        return json(200, [{ name: `Uocm:${region.toUpperCase()}-AD-1` }]);
      return json(404, { code: 'NotAuthorizedOrNotFound' });
    }
    const listKinds: Record<string, string> = {
      '/vcns': 'vcn',
      '/internetGateways': 'internetgateway',
      '/networkSecurityGroups': 'networksecuritygroup',
      '/subnets': 'subnet',
    };
    const kind = listKinds[p];
    if (kind && req.method === 'GET') {
      const dn = req.query.get('displayName');
      return json(
        200,
        [...this.oci_.entries()]
          .filter(
            ([, v]) =>
              v.kind === kind &&
              (!dn || v.displayName === dn) &&
              (!req.query.get('vcnId') || v.body.vcnId === req.query.get('vcnId')),
          )
          .map(([id, v]) => ({
            id,
            lifecycleState: v.state,
            displayName: v.displayName,
            freeformTags: v.body.freeformTags ?? {},
          })),
      );
    }
    if (kind && req.method === 'POST') {
      const id = ocid(kind, region);
      const extra: Record<string, unknown> = {};
      if (kind === 'vcn') {
        const rt = ocid('routetable', region);
        const sl = ocid('securitylist', region);
        this.oci_.set(rt, {
          kind: 'routetable',
          displayName: 'default',
          state: 'AVAILABLE',
          body: { routeRules: [] },
        });
        // Oracle's default security list lets SSH in from everywhere.
        this.oci_.set(sl, {
          kind: 'securitylist',
          displayName: 'default',
          state: 'AVAILABLE',
          body: {
            ingressSecurityRules: [
              {
                source: '0.0.0.0/0',
                protocol: '6',
                tcpOptions: { destinationPortRange: { min: 22, max: 22 } },
              },
            ],
          },
        });
        extra.defaultRouteTableId = rt;
        extra.defaultSecurityListId = sl;
      }
      if (kind === 'networksecuritygroup') extra.rules = [];
      this.oci_.set(id, {
        kind,
        displayName: String(b.displayName),
        state: 'AVAILABLE',
        body: { ...b, ...extra },
      });
      return json(200, { id, lifecycleState: 'AVAILABLE', ...extra });
    }
    if (
      (m =
        /^\/(vcns|internetGateways|networkSecurityGroups|subnets|routeTables|securityLists)\/([a-z0-9.-]+)$/.exec(
          p,
        ))
    ) {
      const res = this.oci_.get(m[2] ?? '');
      if (!res) return json(404, { code: 'NotAuthorizedOrNotFound' });
      if (req.method === 'DELETE') {
        // Like OCI: a VCN goes with its default route table and security list.
        for (const k of ['defaultRouteTableId', 'defaultSecurityListId']) {
          const dep = res.body[k];
          if (typeof dep === 'string') this.oci_.delete(dep);
        }
        this.oci_.delete(m[2] ?? '');
        return json(204);
      }
      if (req.method === 'PUT') res.body = { ...res.body, ...b };
      return json(200, { id: m[2], lifecycleState: res.state, ...res.body });
    }
    if ((m = /^\/networkSecurityGroups\/([a-z0-9.-]+)\/securityRules$/.exec(p))) {
      const res = this.oci_.get(m[1] ?? '');
      if (!res) return json(404, { code: 'NotAuthorizedOrNotFound' });
      return json(200, (res.body.rules as unknown[]) ?? []);
    }
    if (
      (m = /^\/networkSecurityGroups\/([a-z0-9.-]+)\/actions\/(add|remove)SecurityRules$/.exec(p))
    ) {
      const res = this.oci_.get(m[1] ?? '');
      if (!res) return json(404, { code: 'NotAuthorizedOrNotFound' });
      let rules = (res.body.rules as { id: string }[]) ?? [];
      if (m[2] === 'add') {
        for (const r of (b.securityRules ?? []) as Record<string, unknown>[])
          rules.push({ ...r, id: `R${nextId()}` });
      } else {
        const ids = (b.securityRuleIds ?? []) as string[];
        rules = rules.filter((r) => !ids.includes(r.id));
      }
      res.body.rules = rules;
      return json(200, {});
    }
    if (p === '/images') {
      return json(200, [
        { id: ocid('image', region), displayName: 'Canonical-Ubuntu-24.04-aarch64-2026.10.01-0' },
        { id: ocid('image', region), displayName: 'Canonical-Ubuntu-24.04-2026.10.01-0' },
      ]);
    }
    if (p === '/instances' && req.method === 'GET') {
      const dn = req.query.get('displayName');
      const list = [...this.vms.values()].filter(
        (v) => v.provider === 'oracle' && (!dn || v.name === dn),
      );
      return json(
        200,
        list.map((v) => ({
          id: v.id,
          lifecycleState: this.ociState(v),
          displayName: v.name,
          freeformTags: v.body.freeformTags ?? {},
        })),
      );
    }
    if (p === '/instances' && req.method === 'POST') {
      const id = ocid('instance', region);
      const meta = (b.metadata ?? {}) as Record<string, string>;
      const vm: FakeVm = {
        provider: 'oracle',
        id,
        name: String(b.displayName),
        size: String(b.shape),
        region,
        status: 'creating',
        polls: this.createPolls,
        userData: meta.user_data ?? '',
        body: b,
      };
      this.vms.set(id, vm);
      return json(200, { id, lifecycleState: 'PROVISIONING' });
    }
    if ((m = /^\/instances\/([a-z0-9.-]+)$/.exec(p))) {
      const vm = this.vms.get(m[1] ?? '');
      if (!vm) return json(404, { code: 'NotAuthorizedOrNotFound' });
      if (req.method === 'DELETE') {
        this.vms.delete(vm.id);
        return json(204);
      }
      if (req.method === 'POST') {
        const action = u.searchParams.get('action');
        vm.status = action === 'START' ? 'starting' : 'stopping';
        return json(200, { id: vm.id, lifecycleState: this.ociState(vm) });
      }
      this.tick(vm);
      return json(200, { id: vm.id, lifecycleState: this.ociState(vm) });
    }
    if (p === '/vnicAttachments') {
      const vm = this.vms.get(req.query.get('instanceId') ?? '');
      return json(200, vm ? [{ vnicId: ocid('vnic', region), lifecycleState: 'ATTACHED' }] : []);
    }
    if (/^\/vnics\/[a-z0-9.-]+$/.test(p)) return json(200, { publicIp: '203.0.113.40' });
    return json(404, { code: 'NotAuthorizedOrNotFound' });
  }

  private ociState(v: FakeVm): string {
    return {
      creating: 'PROVISIONING',
      running: 'RUNNING',
      off: 'STOPPED',
      stopping: 'STOPPING',
      starting: 'STARTING',
    }[v.status];
  }

  /** Ingress rules of the OCI NSG of a machine as tcp/25565. */
  ociPorts(name: string): string[] {
    const nsg = [...this.oci_.values()].find(
      (v) => v.kind === 'networksecuritygroup' && v.displayName === `hz-${name}`,
    );
    return ((nsg?.body.rules ?? []) as Record<string, unknown>[])
      .map((r) => {
        const opts = (r.tcpOptions ?? r.udpOptions) as { destinationPortRange: { min: number } };
        return `${r.protocol === '6' ? 'tcp' : 'udp'}/${opts.destinationPortRange.min}`;
      })
      .sort();
  }
}
