import { z } from 'zod';
import { isCloudRegion, USD_TO_EUR, vultrApiKeySchema } from '@hz/shared';
import { nsgRules, throwawaySshPublicKey, type NsgRule } from '../azure.js';
import type {
  CreateSpec,
  DeleteStep,
  MachineRef,
  Power,
  ProvisionStep,
  SizeOffer,
} from '../driver.js';
import { CloudError } from '../errors.js';
import { genericError, idSeg, parseJson, UNEXPECTED, type RawResponse } from '../http.js';
import { machineTag, ProviderDriver, resName } from './base.js';
import type { ProviderCredentials } from './store.js';

/**
 * Vultr (api.vultr.com/v2, API key; Vultr can restrict the key to the hub's IP). Per
 * machine: a firewall group `hz-<name>` (inbound only the game ports, IPv4 and IPv6),
 * a throwaway SSH key, the instance (Ubuntu 24.04 x64 from the OS list, cloud-init
 * base64 in user_data). The default password Vultr returns is never read or stored.
 * Vultr bills a stopped instance.
 */

export const VULTR_API = 'https://api.vultr.com/v2';

const errorSchema = z.object({ error: z.string().max(500).optional() });

export function vultrError(status: number, body: string): CloudError {
  let msg = '';
  try {
    const p = errorSchema.safeParse(JSON.parse(body));
    msg = (p.success ? p.data.error : undefined) ?? '';
  } catch {
    // Not JSON: keep the defaults.
  }
  if (status === 401) return new CloudError('Zugangsdaten ungültig');
  if (status === 403) return new CloudError('Keine Berechtigung beim Anbieter');
  if (status === 400 && /limit/i.test(msg))
    return new CloudError('Kontingent der Region erschöpft');
  if (status === 400 && /plan|unavailable|not available/i.test(msg)) {
    return new CloudError('Größe in der Region nicht verfügbar');
  }
  return genericError(status);
}

const uuid = z.uuid();

const instanceSchema = z.object({
  id: uuid,
  status: z.string().max(40),
  power_status: z.string().max(40),
  main_ip: z.string().max(60).optional(),
});

const plansSchema = z.object({
  plans: z
    .array(
      z.object({
        id: z.string().max(64),
        vcpu_count: z.number(),
        ram: z.number(),
        monthly_cost: z.number(),
        hourly_cost: z.number().optional(),
        type: z.string().max(20).optional(),
        locations: z.array(z.string().max(20)).max(100),
      }),
    )
    .max(500),
});

const osSchema = z.object({
  os: z
    .array(
      z.object({
        id: z.number().int(),
        name: z.string().max(100),
        arch: z.string().max(20),
        family: z.string().max(40),
      }),
    )
    .max(1000),
});

export class VultrDriver extends ProviderDriver {
  readonly provider = 'vultr' as const;
  protected readonly mapError = vultrError;
  private osId: number | null = null;

  private async api(
    c: ProviderCredentials | null,
    method: 'GET' | 'POST' | 'DELETE',
    path: string,
    body?: unknown,
  ): Promise<RawResponse> {
    if (c && !vultrApiKeySchema.safeParse(c.secret).success)
      throw new CloudError('Zugangsdaten ungültig');
    return this.http.send(
      method,
      `${VULTR_API}${path}`,
      {
        ...(c ? { authorization: `Bearer ${c.secret}` } : {}),
        accept: 'application/json',
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      body !== undefined ? JSON.stringify(body) : undefined,
    );
  }

  async test(c: ProviderCredentials): Promise<void> {
    this.ok(await this.api(c, 'GET', '/account'), [200]);
  }

  /** Plans are public: live prices even without a key. */
  protected async liveSizes(
    _c: ProviderCredentials | null,
    region: string,
  ): Promise<SizeOffer[] | null> {
    const res = this.ok(await this.api(null, 'GET', '/plans?type=vc2&per_page=500'), [200]);
    const p = plansSchema.safeParse(parseJson(res));
    if (!p.success) throw new CloudError(UNEXPECTED);
    return p.data.plans
      .filter((x) => x.locations.includes(region) && /^vc2-\d+c-\d+gb$/.test(x.id))
      .map((x) => ({
        size: x.id,
        vcpus: x.vcpu_count,
        ramGb: Math.round((x.ram / 1024) * 10) / 10,
        freeTier: false,
        shared: true,
        computeEurPerHour:
          Math.round((x.hourly_cost ?? x.monthly_cost / 730) * USD_TO_EUR * 10_000) / 10_000,
        monthCapEur: Math.round(x.monthly_cost * USD_TO_EUR * 100) / 100,
        source: 'live' as const,
      }));
  }

  private async ubuntu(c: ProviderCredentials): Promise<number> {
    if (this.osId !== null) return this.osId;
    const res = this.ok(await this.api(c, 'GET', '/os?per_page=500'), [200]);
    const p = osSchema.safeParse(parseJson(res));
    if (!p.success) throw new CloudError(UNEXPECTED);
    const os = p.data.os.find(
      (o) => o.arch === 'x64' && o.family === 'ubuntu' && /^Ubuntu 24\.04( LTS)? x64$/.test(o.name),
    );
    if (!os) throw new CloudError('Kein passendes Ubuntu-Image gefunden');
    this.osId = os.id;
    return os.id;
  }

  /** Firewall groups have no tags: the description carries the machine tag. */
  private fwDescription(m: MachineRef): string {
    return `${resName(m)} ${machineTag(m)}`;
  }

  private async findFirewall(c: ProviderCredentials, m: MachineRef): Promise<string | null> {
    const name = this.fwDescription(m);
    const res = this.ok(await this.api(c, 'GET', '/firewalls?per_page=500'), [200]);
    const p = z
      .object({
        firewall_groups: z
          .array(z.object({ id: uuid, description: z.string().max(255) }))
          .max(1000),
      })
      .safeParse(parseJson(res));
    if (!p.success) throw new CloudError(UNEXPECTED);
    return p.data.firewall_groups.find((f) => f.description === name)?.id ?? null;
  }

  /** SSH keys have no tags: the key is named after the machine tag (unique per machine). */
  private async findKey(c: ProviderCredentials, m: MachineRef): Promise<string | null> {
    const name = machineTag(m);
    const res = this.ok(await this.api(c, 'GET', '/ssh-keys?per_page=500'), [200]);
    const p = z
      .object({ ssh_keys: z.array(z.object({ id: uuid, name: z.string().max(255) })).max(1000) })
      .safeParse(parseJson(res));
    if (!p.success) throw new CloudError(UNEXPECTED);
    return p.data.ssh_keys.find((k) => k.name === name)?.id ?? null;
  }

  private async getInstance(
    c: ProviderCredentials,
    id: string,
  ): Promise<z.infer<typeof instanceSchema> | null> {
    const res = await this.api(c, 'GET', `/instances/${idSeg(id)}`);
    if (res.status === 404) return null;
    this.ok(res, [200]);
    const p = z.object({ instance: instanceSchema }).safeParse(parseJson(res));
    if (!p.success) throw new CloudError(UNEXPECTED);
    return p.data.instance;
  }

  private async instanceId(c: ProviderCredentials, m: MachineRef): Promise<string | null> {
    if (m.refs.instance) return m.refs.instance;
    const tag = machineTag(m);
    const res = this.ok(
      await this.api(c, 'GET', `/instances?tag=${encodeURIComponent(tag)}&per_page=20`),
      [200],
    );
    const p = z
      .object({
        instances: z
          .array(z.object({ id: uuid, tags: z.array(z.string().max(255)).max(50).optional() }))
          .max(50),
      })
      .safeParse(parseJson(res));
    if (!p.success) throw new CloudError(UNEXPECTED);
    const i = p.data.instances.find((x) => x.tags?.includes(tag));
    if (!i) return null;
    m.saveRefs({ instance: i.id });
    return i.id;
  }

  async provision(c: ProviderCredentials, m: MachineRef): Promise<ProvisionStep> {
    if (!isCloudRegion('vultr', m.region)) throw new CloudError(UNEXPECTED);
    if (!m.refs.firewall) {
      const id = await this.findFirewall(c, m);
      if (id !== null) m.saveRefs({ firewall: id });
      else
        return {
          kind: 'run',
          text: 'Firewall wird angelegt',
          run: async () => {
            const res = this.ok(
              await this.api(c, 'POST', '/firewalls', { description: this.fwDescription(m) }),
              [201],
            );
            const p = z
              .object({ firewall_group: z.object({ id: uuid }) })
              .safeParse(parseJson(res));
            if (!p.success) throw new CloudError(UNEXPECTED);
            m.saveRefs({ firewall: p.data.firewall_group.id });
          },
        };
    }
    if (!m.refs.sshKey) {
      const id = await this.findKey(c, m);
      if (id !== null) m.saveRefs({ sshKey: id });
      else
        return {
          kind: 'run',
          text: 'SSH-Schlüssel wird hinterlegt (ohne Passwort)',
          run: async () => {
            const res = this.ok(
              await this.api(c, 'POST', '/ssh-keys', {
                name: machineTag(m),
                ssh_key: throwawaySshPublicKey(),
              }),
              [201],
            );
            const p = z.object({ ssh_key: z.object({ id: uuid }) }).safeParse(parseJson(res));
            if (!p.success) throw new CloudError(UNEXPECTED);
            m.saveRefs({ sshKey: p.data.ssh_key.id });
          },
        };
    }
    const id = await this.instanceId(c, m);
    if (id === null) return { kind: 'create' };
    const i = await this.getInstance(c, id);
    if (!i) {
      m.saveRefs({ instance: null });
      return { kind: 'create' };
    }
    if (i.status !== 'active' || i.power_status !== 'running') return { kind: 'wait' };
    const ip =
      i.main_ip && z.ipv4().safeParse(i.main_ip).success && i.main_ip !== '0.0.0.0'
        ? i.main_ip
        : null;
    return { kind: 'ready', publicIp: m.publicIp ? ip : null };
  }

  async createVm(c: ProviderCredentials, m: MachineRef, spec: CreateSpec): Promise<void> {
    const firewall = uuid.parse(m.refs.firewall);
    const sshKey = uuid.parse(m.refs.sshKey);
    const osId = await this.ubuntu(c);
    const res = this.ok(
      await this.api(c, 'POST', '/instances', {
        region: m.region,
        plan: m.size,
        os_id: osId,
        label: m.name,
        hostname: m.name,
        user_data: Buffer.from(spec.userData, 'utf8').toString('base64'),
        firewall_group_id: firewall,
        sshkey_id: [sshKey],
        enable_ipv6: true,
        backups: 'disabled',
        tags: ['hz', machineTag(m)],
      }),
      [202, 201],
    );
    // The answer carries a default password: only the id is read.
    const p = z.object({ instance: z.object({ id: uuid }) }).safeParse(parseJson(res));
    if (p.success) m.saveRefs({ instance: p.data.instance.id });
  }

  async power(c: ProviderCredentials, m: MachineRef): Promise<Power> {
    const id = await this.instanceId(c, m);
    if (id === null) return null;
    const i = await this.getInstance(c, id);
    if (!i) return null;
    if (i.status === 'pending') return 'starting';
    if (i.power_status === 'running') return 'running';
    if (i.power_status === 'stopped') {
      this.settled(m);
      return 'off';
    }
    return 'other';
  }

  async start(c: ProviderCredentials, m: MachineRef): Promise<void> {
    const id = await this.instanceId(c, m);
    if (id === null) throw new CloudError(UNEXPECTED);
    this.ok(await this.api(c, 'POST', `/instances/${idSeg(id)}/start`), [204, 202]);
  }

  async stop(c: ProviderCredentials, m: MachineRef): Promise<void> {
    const id = await this.instanceId(c, m);
    if (id === null) throw new CloudError(UNEXPECTED);
    // Vultr only knows halt (the games were stopped before). Sent once per stop window.
    const halt = async (): Promise<void> => {
      this.ok(await this.api(c, 'POST', `/instances/${idSeg(id)}/halt`), [204, 202]);
    };
    await this.stopWith(m, halt, halt);
  }

  async firewall(c: ProviderCredentials, m: MachineRef, rules: readonly NsgRule[]): Promise<void> {
    const fw = m.refs.firewall;
    if (!fw) throw new CloudError(UNEXPECTED);
    const res = this.ok(
      await this.api(c, 'GET', `/firewalls/${idSeg(fw)}/rules?per_page=500`),
      [200],
    );
    const p = z
      .object({
        firewall_rules: z
          .array(
            z.object({
              id: z.number().int(),
              ip_type: z.string().max(4),
              protocol: z.string().max(10),
              port: z.string().max(20),
              subnet: z.string().max(60),
              subnet_size: z.number().int(),
            }),
          )
          .max(1000),
      })
      .safeParse(parseJson(res));
    if (!p.success) throw new CloudError(UNEXPECTED);
    const want = new Map<
      string,
      { ip_type: 'v4' | 'v6'; protocol: string; port: string; subnet: string; subnet_size: number }
    >();
    for (const r of nsgRules(rules)) {
      for (const [ipType, subnet] of [
        ['v4', '0.0.0.0'],
        ['v6', '::'],
      ] as const) {
        want.set(`${ipType}/${r.proto}/${r.port}`, {
          ip_type: ipType,
          protocol: r.proto,
          port: String(r.port),
          subnet,
          subnet_size: 0,
        });
      }
    }
    for (const have of p.data.firewall_rules) {
      const k = `${have.ip_type}/${have.protocol}/${have.port}`;
      if (want.has(k) && have.subnet_size === 0) {
        want.delete(k);
        continue;
      }
      const del = await this.api(c, 'DELETE', `/firewalls/${idSeg(fw)}/rules/${idSeg(have.id)}`);
      if (del.status !== 404) this.ok(del, [204]);
    }
    for (const rule of want.values()) {
      this.ok(
        await this.api(c, 'POST', `/firewalls/${idSeg(fw)}/rules`, { ...rule, notes: 'hz-game' }),
        [201],
      );
    }
  }

  async deleteStep(c: ProviderCredentials, m: MachineRef): Promise<DeleteStep> {
    const id = await this.instanceId(c, m);
    if (id !== null) {
      const i = await this.getInstance(c, id);
      if (i) {
        return {
          kind: 'run',
          text: 'Server',
          vmGone: false,
          run: async () => {
            const res = await this.api(c, 'DELETE', `/instances/${idSeg(id)}`);
            if (res.status !== 404) this.ok(res, [204]);
          },
        };
      }
      m.saveRefs({ instance: null });
    }
    const fw = m.refs.firewall ?? (await this.findFirewall(c, m));
    if (fw) {
      return {
        kind: 'run',
        text: 'Firewall',
        vmGone: true,
        run: async () => {
          const res = await this.api(c, 'DELETE', `/firewalls/${idSeg(fw)}`);
          if (res.status !== 404) this.ok(res, [204]);
          m.saveRefs({ firewall: null });
        },
      };
    }
    const key = m.refs.sshKey ?? (await this.findKey(c, m));
    if (key) {
      return {
        kind: 'run',
        text: 'SSH-Schlüssel',
        vmGone: true,
        run: async () => {
          const res = await this.api(c, 'DELETE', `/ssh-keys/${idSeg(key)}`);
          if (res.status !== 404) this.ok(res, [204]);
          m.saveRefs({ sshKey: null });
        },
      };
    }
    return { kind: 'gone' };
  }
}
