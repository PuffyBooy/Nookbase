import { z } from 'zod';
import { digitaloceanTokenSchema, isCloudRegion, USD_TO_EUR } from '@hz/shared';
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
 * DigitalOcean (api.digitalocean.com/v2, personal access token). Per machine: a cloud
 * firewall `hz-<name>` bound to the tag `hz-m-<id>` (inbound only the game ports, all
 * outbound), a throwaway SSH key (no root password), the droplet (Ubuntu 24.04,
 * cloud-init in user_data) with that tag. A droplet always has a public IPv4; without
 * "public IP" the firewall stays closed. DigitalOcean bills a powered-off droplet.
 */

export const DO_API = 'https://api.digitalocean.com/v2';
export const DO_IMAGE = 'ubuntu-24-04-x64';

const errorSchema = z.object({
  id: z.string().max(100).optional(),
  message: z.string().max(500).optional(),
});

export function digitaloceanError(status: number, body: string): CloudError {
  let id = '';
  let message = '';
  try {
    const p = errorSchema.safeParse(JSON.parse(body));
    id = (p.success ? p.data.id : undefined) ?? '';
    message = (p.success ? p.data.message : undefined) ?? '';
  } catch {
    // Not JSON: keep the defaults.
  }
  if (status === 401 || id === 'unauthorized') return new CloudError('Zugangsdaten ungültig');
  if (status === 403 || id === 'forbidden')
    return new CloudError('Keine Berechtigung beim Anbieter');
  if (status === 422 && /limit/i.test(message))
    return new CloudError('Kontingent der Region erschöpft');
  if (status === 422 && /size|region|unavailable/i.test(message)) {
    return new CloudError('Größe in der Region nicht verfügbar');
  }
  return genericError(status);
}

const idNum = z.number().int().positive();

const dropletSchema = z.object({
  id: idNum,
  status: z.string().max(40),
  networks: z
    .object({
      v4: z
        .array(z.object({ ip_address: z.ipv4(), type: z.string().max(20) }))
        .max(20)
        .optional(),
    })
    .optional(),
});

const sizesSchema = z.object({
  sizes: z
    .array(
      z.object({
        slug: z.string().max(64),
        memory: z.number(),
        vcpus: z.number(),
        price_monthly: z.number(),
        price_hourly: z.number(),
        regions: z.array(z.string().max(20)).max(100),
        available: z.boolean(),
      }),
    )
    .max(500),
});

const OUTBOUND = [
  { protocol: 'tcp', ports: 'all', destinations: { addresses: ['0.0.0.0/0', '::/0'] } },
  { protocol: 'udp', ports: 'all', destinations: { addresses: ['0.0.0.0/0', '::/0'] } },
  { protocol: 'icmp', destinations: { addresses: ['0.0.0.0/0', '::/0'] } },
];

export class DigitalOceanDriver extends ProviderDriver {
  readonly provider = 'digitalocean' as const;
  protected readonly mapError = digitaloceanError;

  private async api(
    c: ProviderCredentials,
    method: 'GET' | 'POST' | 'PUT' | 'DELETE',
    path: string,
    body?: unknown,
  ): Promise<RawResponse> {
    if (!digitaloceanTokenSchema.safeParse(c.secret).success)
      throw new CloudError('Zugangsdaten ungültig');
    return this.http.send(
      method,
      `${DO_API}${path}`,
      {
        authorization: `Bearer ${c.secret}`,
        accept: 'application/json',
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      body !== undefined ? JSON.stringify(body) : undefined,
    );
  }

  async test(c: ProviderCredentials): Promise<void> {
    this.ok(await this.api(c, 'GET', '/account'), [200]);
  }

  protected async liveSizes(
    c: ProviderCredentials | null,
    region: string,
  ): Promise<SizeOffer[] | null> {
    if (!c) return null;
    const res = this.ok(await this.api(c, 'GET', '/sizes?per_page=200'), [200]);
    const p = sizesSchema.safeParse(parseJson(res));
    if (!p.success) throw new CloudError(UNEXPECTED);
    return p.data.sizes
      .filter((s) => s.available && s.regions.includes(region) && /^s-\d+vcpu-\d+gb$/.test(s.slug))
      .map((s) => ({
        size: s.slug,
        vcpus: s.vcpus,
        ramGb: Math.round((s.memory / 1024) * 10) / 10,
        freeTier: false,
        shared: true,
        computeEurPerHour: Math.round(s.price_hourly * USD_TO_EUR * 10_000) / 10_000,
        monthCapEur: Math.round(s.price_monthly * USD_TO_EUR * 100) / 100,
        source: 'live' as const,
      }));
  }

  private tag(m: MachineRef): string {
    return machineTag(m);
  }

  /** SSH keys have no tags: the key is named after the machine tag (unique per machine). */
  private async findKey(c: ProviderCredentials, m: MachineRef): Promise<string | null> {
    const name = this.tag(m);
    const res = this.ok(await this.api(c, 'GET', '/account/keys?per_page=200'), [200]);
    const p = z
      .object({ ssh_keys: z.array(z.object({ id: idNum, name: z.string().max(200) })).max(500) })
      .safeParse(parseJson(res));
    if (!p.success) throw new CloudError(UNEXPECTED);
    const k = p.data.ssh_keys.find((x) => x.name === name);
    return k ? String(k.id) : null;
  }

  /** The firewall that applies to this machine's tag (never one found by name). */
  private async findFirewall(c: ProviderCredentials, m: MachineRef): Promise<string | null> {
    const tag = this.tag(m);
    const res = this.ok(await this.api(c, 'GET', '/firewalls?per_page=200'), [200]);
    const p = z
      .object({
        firewalls: z
          .array(z.object({ id: z.uuid(), tags: z.array(z.string().max(255)).max(50).optional() }))
          .max(500),
      })
      .safeParse(parseJson(res));
    if (!p.success) throw new CloudError(UNEXPECTED);
    return p.data.firewalls.find((f) => f.tags?.includes(tag))?.id ?? null;
  }

  private async getDroplet(
    c: ProviderCredentials,
    id: string,
  ): Promise<z.infer<typeof dropletSchema> | null> {
    const res = await this.api(c, 'GET', `/droplets/${idSeg(id)}`);
    if (res.status === 404) return null;
    this.ok(res, [200]);
    const p = z.object({ droplet: dropletSchema }).safeParse(parseJson(res));
    if (!p.success) throw new CloudError(UNEXPECTED);
    return p.data.droplet;
  }

  private async dropletId(c: ProviderCredentials, m: MachineRef): Promise<string | null> {
    if (m.refs.droplet) return m.refs.droplet;
    const tag = this.tag(m);
    const res = this.ok(
      await this.api(c, 'GET', `/droplets?tag_name=${encodeURIComponent(tag)}&per_page=20`),
      [200],
    );
    const p = z
      .object({
        droplets: z
          .array(z.object({ id: idNum, tags: z.array(z.string().max(255)).max(50).optional() }))
          .max(50),
      })
      .safeParse(parseJson(res));
    if (!p.success) throw new CloudError(UNEXPECTED);
    const d = p.data.droplets.find((x) => x.tags?.includes(tag));
    if (!d) return null;
    m.saveRefs({ droplet: String(d.id) });
    return String(d.id);
  }

  private firewallBody(m: MachineRef, rules: readonly NsgRule[]): unknown {
    return {
      name: resName(m),
      inbound_rules: nsgRules(rules).map((r) => ({
        protocol: r.proto,
        ports: String(r.port),
        sources: { addresses: ['0.0.0.0/0', '::/0'] },
      })),
      outbound_rules: OUTBOUND,
      tags: [this.tag(m)],
    };
  }

  async provision(c: ProviderCredentials, m: MachineRef): Promise<ProvisionStep> {
    if (!isCloudRegion('digitalocean', m.region)) throw new CloudError(UNEXPECTED);
    if (!m.refs.firewall) {
      const id = await this.findFirewall(c, m);
      if (id !== null) m.saveRefs({ firewall: id });
      else
        return {
          kind: 'run',
          text: 'Firewall wird angelegt',
          run: async () => {
            const res = this.ok(
              await this.api(c, 'POST', '/firewalls', this.firewallBody(m, [])),
              [202, 201],
            );
            const p = z.object({ firewall: z.object({ id: z.uuid() }) }).safeParse(parseJson(res));
            if (!p.success) throw new CloudError(UNEXPECTED);
            m.saveRefs({ firewall: p.data.firewall.id });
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
              await this.api(c, 'POST', '/account/keys', {
                name: this.tag(m),
                public_key: throwawaySshPublicKey(),
              }),
              [201],
            );
            const p = z.object({ ssh_key: z.object({ id: idNum }) }).safeParse(parseJson(res));
            if (!p.success) throw new CloudError(UNEXPECTED);
            m.saveRefs({ sshKey: String(p.data.ssh_key.id) });
          },
        };
    }
    const id = await this.dropletId(c, m);
    if (id === null) return { kind: 'create' };
    const d = await this.getDroplet(c, id);
    if (!d) {
      m.saveRefs({ droplet: null });
      return { kind: 'create' };
    }
    if (d.status !== 'active') return { kind: 'wait' };
    const ip = d.networks?.v4?.find((n) => n.type === 'public')?.ip_address ?? null;
    return { kind: 'ready', publicIp: m.publicIp ? ip : null };
  }

  async createVm(c: ProviderCredentials, m: MachineRef, spec: CreateSpec): Promise<void> {
    const sshKey = Number(m.refs.sshKey);
    if (!Number.isInteger(sshKey)) throw new CloudError(UNEXPECTED);
    const res = this.ok(
      await this.api(c, 'POST', '/droplets', {
        name: m.name,
        region: m.region,
        size: m.size,
        image: DO_IMAGE,
        ssh_keys: [sshKey],
        user_data: spec.userData,
        ipv6: true,
        monitoring: false,
        backups: false,
        tags: ['hz', this.tag(m)],
      }),
      [202, 201],
    );
    const p = z.object({ droplet: z.object({ id: idNum }) }).safeParse(parseJson(res));
    if (p.success) m.saveRefs({ droplet: String(p.data.droplet.id) });
  }

  async power(c: ProviderCredentials, m: MachineRef): Promise<Power> {
    const id = await this.dropletId(c, m);
    if (id === null) return null;
    const d = await this.getDroplet(c, id);
    if (!d) return null;
    switch (d.status) {
      case 'active':
        return 'running';
      case 'off':
      case 'archive':
        this.settled(m);
        return 'off';
      case 'new':
        return 'starting';
      default:
        return 'other';
    }
  }

  private async action(
    c: ProviderCredentials,
    m: MachineRef,
    type: 'power_on' | 'shutdown' | 'power_off',
  ): Promise<void> {
    const id = await this.dropletId(c, m);
    if (id === null) throw new CloudError(UNEXPECTED);
    this.ok(await this.api(c, 'POST', `/droplets/${idSeg(id)}/actions`, { type }), [201, 200]);
  }

  async start(c: ProviderCredentials, m: MachineRef): Promise<void> {
    this.settled(m);
    await this.action(c, m, 'power_on');
  }

  stop(c: ProviderCredentials, m: MachineRef): Promise<void> {
    return this.stopWith(
      m,
      () => this.action(c, m, 'shutdown'),
      () => this.action(c, m, 'power_off'),
    );
  }

  async firewall(c: ProviderCredentials, m: MachineRef, rules: readonly NsgRule[]): Promise<void> {
    const id = m.refs.firewall;
    if (!id) throw new CloudError(UNEXPECTED);
    this.ok(
      await this.api(c, 'PUT', `/firewalls/${idSeg(id)}`, this.firewallBody(m, rules)),
      [200],
    );
  }

  async deleteStep(c: ProviderCredentials, m: MachineRef): Promise<DeleteStep> {
    const id = await this.dropletId(c, m);
    if (id !== null) {
      const d = await this.getDroplet(c, id);
      if (d) {
        return {
          kind: 'run',
          text: 'Droplet',
          vmGone: false,
          run: async () => {
            const res = await this.api(c, 'DELETE', `/droplets/${idSeg(id)}`);
            if (res.status !== 404) this.ok(res, [204, 202]);
          },
        };
      }
      m.saveRefs({ droplet: null });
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
          const res = await this.api(c, 'DELETE', `/account/keys/${idSeg(key)}`);
          if (res.status !== 404) this.ok(res, [204]);
          m.saveRefs({ sshKey: null });
        },
      };
    }
    return { kind: 'gone' };
  }
}
