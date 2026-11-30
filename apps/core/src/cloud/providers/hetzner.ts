import { z } from 'zod';
import { hetznerTokenSchema, isCloudRegion } from '@hz/shared';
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
import { MACHINE_LABEL, machineTag, ProviderDriver, resName } from './base.js';
import type { ProviderCredentials } from './store.js';

/**
 * Hetzner Cloud (api.hetzner.cloud/v1, bearer token of one project). Per machine: a
 * firewall `hz-<name>` (inbound only the game ports), a throwaway SSH key `hz-<name>`
 * (so Hetzner sets no root password), the server `<name>` (Ubuntu 24.04, cloud-init in
 * user_data). Hetzner bills a stopped server: sleeping saves nothing there.
 */

export const HETZNER_API = 'https://api.hetzner.cloud/v1';
export const HETZNER_IMAGE = 'ubuntu-24.04';

const errorSchema = z.object({
  error: z.object({ code: z.string().max(100).optional() }).optional(),
});

export function hetznerError(status: number, body: string): CloudError {
  let code = '';
  try {
    const p = errorSchema.safeParse(JSON.parse(body));
    code = (p.success ? p.data.error?.code : undefined) ?? '';
  } catch {
    // Not JSON: keep the defaults.
  }
  if (code === 'unauthorized' || status === 401) return new CloudError('Zugangsdaten ungültig');
  if (code === 'forbidden' || code === 'token_readonly')
    return new CloudError('Keine Berechtigung beim Anbieter');
  if (code === 'resource_limit_exceeded') return new CloudError('Kontingent der Region erschöpft');
  if (code === 'resource_unavailable' || code === 'placement_error') {
    return new CloudError('Größe in der Region nicht verfügbar');
  }
  if (
    code === 'locked' ||
    code === 'conflict' ||
    code === 'rate_limit_exceeded' ||
    code === 'resource_in_use'
  ) {
    return new CloudError('Anbieter nicht erreichbar', true);
  }
  return genericError(status);
}

const idObj = z.object({ id: z.number().int().positive() });

/** First id of `key` in a list answer. */
/** First item of a list answer whose label `hz-machine` is exactly `tag` (checked here too). */
export function taggedId(data: unknown, key: string, tag: string): number | null {
  const obj = z.record(z.string(), z.unknown()).safeParse(data);
  const arr = z
    .array(idObj.extend({ labels: z.record(z.string(), z.string()).optional() }))
    .max(200)
    .safeParse(obj.success ? obj.data[key] : undefined);
  if (!arr.success) throw new CloudError(UNEXPECTED);
  return arr.data.find((x) => x.labels?.[MACHINE_LABEL] === tag)?.id ?? null;
}

const serverSchema = z.object({
  id: z.number().int().positive(),
  status: z.string().max(40),
  public_net: z.object({ ipv4: z.object({ ip: z.ipv4() }).nullable().optional() }).optional(),
});

const priceSchema = z.object({
  location: z.string().max(20),
  price_hourly: z.object({ net: z.string().max(40) }),
  price_monthly: z.object({ net: z.string().max(40) }),
});
const serverTypesSchema = z.object({
  server_types: z
    .array(
      z.object({
        name: z.string().max(64),
        cores: z.number(),
        memory: z.number(),
        cpu_type: z.string().max(20).optional(),
        architecture: z.string().max(20).optional(),
        deprecated: z.boolean().nullable().optional(),
        deprecation: z.unknown().optional(),
        prices: z.array(priceSchema).max(50),
      }),
    )
    .max(200),
});

export class HetznerDriver extends ProviderDriver {
  readonly provider = 'hetzner' as const;
  protected readonly mapError = hetznerError;

  private async api(
    c: ProviderCredentials,
    method: 'GET' | 'POST' | 'DELETE',
    path: string,
    body?: unknown,
  ): Promise<RawResponse> {
    if (!hetznerTokenSchema.safeParse(c.secret).success)
      throw new CloudError('Zugangsdaten ungültig');
    return this.http.send(
      method,
      `${HETZNER_API}${path}`,
      {
        authorization: `Bearer ${c.secret}`,
        accept: 'application/json',
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      body !== undefined ? JSON.stringify(body) : undefined,
    );
  }

  async test(c: ProviderCredentials): Promise<void> {
    this.ok(await this.api(c, 'GET', '/servers?per_page=1'), [200]);
  }

  protected async liveSizes(
    c: ProviderCredentials | null,
    region: string,
  ): Promise<SizeOffer[] | null> {
    if (!c) return null;
    const res = this.ok(await this.api(c, 'GET', '/server_types?per_page=50'), [200]);
    const p = serverTypesSchema.safeParse(parseJson(res));
    if (!p.success) throw new CloudError(UNEXPECTED);
    const out: SizeOffer[] = [];
    for (const t of p.data.server_types) {
      if (t.architecture !== undefined && t.architecture !== 'x86') continue;
      if (t.deprecated === true || (t.deprecation !== undefined && t.deprecation !== null))
        continue;
      const price = t.prices.find((x) => x.location === region);
      if (!price) continue;
      const hour = Number(price.price_hourly.net);
      const month = Number(price.price_monthly.net);
      if (!Number.isFinite(hour) || !Number.isFinite(month)) continue;
      out.push({
        size: t.name,
        vcpus: t.cores,
        ramGb: t.memory,
        freeTier: false,
        shared: t.cpu_type !== 'dedicated',
        computeEurPerHour: Math.round(hour * 10_000) / 10_000,
        monthCapEur: Math.round(month * 100) / 100,
        source: 'live',
      });
    }
    return out;
  }

  /**
   * Id of the resource carrying this machine's label, or null. The name is never used:
   * a foreign resource with the same name is neither adopted nor deleted.
   */
  private async findTagged(
    c: ProviderCredentials,
    kind: 'firewalls' | 'ssh_keys' | 'servers',
    m: MachineRef,
  ): Promise<number | null> {
    const tag = machineTag(m);
    const sel = encodeURIComponent(`${MACHINE_LABEL}==${tag}`);
    const res = this.ok(await this.api(c, 'GET', `/${kind}?label_selector=${sel}`), [200]);
    return taggedId(parseJson(res), kind, tag);
  }

  private labels(m: MachineRef): Record<string, string> {
    return { hz: 'cloud', [MACHINE_LABEL]: machineTag(m) };
  }

  private async getServer(
    c: ProviderCredentials,
    id: string,
  ): Promise<z.infer<typeof serverSchema> | null> {
    const res = await this.api(c, 'GET', `/servers/${idSeg(id)}`);
    if (res.status === 404) return null;
    this.ok(res, [200]);
    const p = z.object({ server: serverSchema }).safeParse(parseJson(res));
    if (!p.success) throw new CloudError(UNEXPECTED);
    return p.data.server;
  }

  private async serverId(c: ProviderCredentials, m: MachineRef): Promise<string | null> {
    if (m.refs.server) return m.refs.server;
    const id = await this.findTagged(c, 'servers', m);
    if (id === null) return null;
    m.saveRefs({ server: String(id) });
    return String(id);
  }

  async provision(c: ProviderCredentials, m: MachineRef): Promise<ProvisionStep> {
    if (!isCloudRegion('hetzner', m.region)) throw new CloudError(UNEXPECTED);
    const name = resName(m);
    if (!m.refs.firewall) {
      const id = await this.findTagged(c, 'firewalls', m);
      if (id !== null) m.saveRefs({ firewall: String(id) });
      else
        return {
          kind: 'run',
          text: 'Firewall wird angelegt',
          run: async () => {
            const res = this.ok(
              await this.api(c, 'POST', '/firewalls', { name, rules: [], labels: this.labels(m) }),
              [201],
            );
            const p = z.object({ firewall: idObj }).safeParse(parseJson(res));
            if (!p.success) throw new CloudError(UNEXPECTED);
            m.saveRefs({ firewall: String(p.data.firewall.id) });
          },
        };
    }
    if (!m.refs.sshKey) {
      const id = await this.findTagged(c, 'ssh_keys', m);
      if (id !== null) m.saveRefs({ sshKey: String(id) });
      else
        return {
          kind: 'run',
          text: 'SSH-Schlüssel wird hinterlegt (ohne Passwort)',
          run: async () => {
            const res = this.ok(
              await this.api(c, 'POST', '/ssh_keys', {
                name,
                public_key: throwawaySshPublicKey(),
                labels: this.labels(m),
              }),
              [201],
            );
            const p = z.object({ ssh_key: idObj }).safeParse(parseJson(res));
            if (!p.success) throw new CloudError(UNEXPECTED);
            m.saveRefs({ sshKey: String(p.data.ssh_key.id) });
          },
        };
    }
    const id = await this.serverId(c, m);
    if (id === null) return { kind: 'create' };
    const s = await this.getServer(c, id);
    if (!s) {
      m.saveRefs({ server: null });
      return { kind: 'create' };
    }
    if (s.status !== 'running') return { kind: 'wait' };
    return { kind: 'ready', publicIp: m.publicIp ? (s.public_net?.ipv4?.ip ?? null) : null };
  }

  async createVm(c: ProviderCredentials, m: MachineRef, spec: CreateSpec): Promise<void> {
    const firewall = Number(m.refs.firewall);
    const sshKey = Number(m.refs.sshKey);
    if (!Number.isInteger(firewall) || !Number.isInteger(sshKey)) throw new CloudError(UNEXPECTED);
    const res = this.ok(
      await this.api(c, 'POST', '/servers', {
        name: m.name,
        server_type: m.size,
        location: m.region,
        image: HETZNER_IMAGE,
        user_data: spec.userData,
        ssh_keys: [sshKey],
        firewalls: [{ firewall }],
        // Without IPv4 the server still needs a way out (apt, Tailscale): IPv6 stays on.
        public_net: { enable_ipv4: m.publicIp, enable_ipv6: true },
        start_after_create: true,
        labels: this.labels(m),
      }),
      [201],
    );
    const p = z.object({ server: idObj }).safeParse(parseJson(res));
    if (p.success) m.saveRefs({ server: String(p.data.server.id) });
  }

  async power(c: ProviderCredentials, m: MachineRef): Promise<Power> {
    const id = await this.serverId(c, m);
    if (id === null) return null;
    const s = await this.getServer(c, id);
    if (!s) return null;
    switch (s.status) {
      case 'running':
        return 'running';
      case 'off':
        this.settled(m);
        return 'off';
      case 'initializing':
      case 'starting':
        return 'starting';
      case 'stopping':
      case 'deleting':
        return 'stopping';
      default:
        return 'other';
    }
  }

  private async action(
    c: ProviderCredentials,
    m: MachineRef,
    action: 'poweron' | 'shutdown' | 'poweroff',
  ): Promise<void> {
    const id = await this.serverId(c, m);
    if (id === null) throw new CloudError(UNEXPECTED);
    this.ok(await this.api(c, 'POST', `/servers/${idSeg(id)}/actions/${action}`), [201]);
  }

  async start(c: ProviderCredentials, m: MachineRef): Promise<void> {
    this.settled(m);
    await this.action(c, m, 'poweron');
  }

  stop(c: ProviderCredentials, m: MachineRef): Promise<void> {
    return this.stopWith(
      m,
      () => this.action(c, m, 'shutdown'),
      () => this.action(c, m, 'poweroff'),
    );
  }

  async firewall(c: ProviderCredentials, m: MachineRef, rules: readonly NsgRule[]): Promise<void> {
    const id = m.refs.firewall;
    if (!id) throw new CloudError(UNEXPECTED);
    this.ok(
      await this.api(c, 'POST', `/firewalls/${idSeg(id)}/actions/set_rules`, {
        rules: nsgRules(rules).map((r) => ({
          direction: 'in',
          protocol: r.proto,
          port: String(r.port),
          source_ips: ['0.0.0.0/0', '::/0'],
          description: `hz-game-${r.proto}-${r.port}`,
        })),
      }),
      [201, 200],
    );
  }

  async deleteStep(c: ProviderCredentials, m: MachineRef): Promise<DeleteStep> {
    const id = await this.serverId(c, m);
    if (id !== null) {
      const s = await this.getServer(c, id);
      if (s) {
        if (s.status === 'deleting') return { kind: 'wait', text: 'Server', vmGone: false };
        return {
          kind: 'run',
          text: 'Server',
          vmGone: false,
          run: async () => {
            const res = await this.api(c, 'DELETE', `/servers/${idSeg(id)}`);
            if (res.status !== 404) this.ok(res, [200, 201, 204]);
          },
        };
      }
      m.saveRefs({ server: null });
    }
    for (const [ref, kind, text] of [
      ['firewall', 'firewalls', 'Firewall'],
      ['sshKey', 'ssh_keys', 'SSH-Schlüssel'],
    ] as const) {
      const rid = m.refs[ref] ?? (await this.findTagged(c, kind, m))?.toString();
      if (!rid) continue;
      return {
        kind: 'run',
        text,
        vmGone: true,
        run: async () => {
          const res = await this.api(c, 'DELETE', `/${kind}/${idSeg(rid)}`);
          // The firewall is still attached for a moment after the server is gone.
          if (res.status !== 404) this.ok(res, [200, 204]);
          m.saveRefs({ [ref]: null });
        },
      };
    }
    return { kind: 'gone' };
  }
}
