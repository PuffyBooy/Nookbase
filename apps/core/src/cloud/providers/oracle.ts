import { createHash, createPrivateKey, createSign, type KeyObject } from 'node:crypto';
import { z } from 'zod';
import {
  isCloudRegion,
  OCI_SHAPES,
  ociCompartmentSchema,
  ociFingerprintSchema,
  ociTenancySchema,
  ociUserSchema,
} from '@hz/shared';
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
 * Oracle Cloud Infrastructure (Core Services API 20160918). Every request is signed
 * (HTTP Signature, rsa-sha256 over date, (request-target), host and for bodies
 * content-length, content-type, x-content-sha256) with the API key of an IAM user;
 * the private key never leaves the core. Hosts: only iaas.<region>.oraclecloud.com and
 * identity.<region>.oraclecloud.com of the regions in OCI_REGIONS.
 *
 * Per machine its own VCN `hz-<name>` (10.78.0.0/16) with internet gateway, default
 * route, the default security list emptied (Oracle's default lets SSH in from
 * everywhere), a network security group for the game ports and one public subnet; the
 * instance (Ubuntu 24.04 x86, cloud-init base64 in metadata.user_data, throwaway SSH
 * key, no password). Deleting removes all of it. Stopped instances bill only the boot
 * volume. Prices: static table (no price API with this key).
 */

export const OCI_API_VERSION = '20160918';
export const OCI_VCN_CIDR = '10.78.0.0/16';
export const OCI_SUBNET_CIDR = '10.78.0.0/24';

const errorSchema = z.object({
  code: z.string().max(100).optional(),
  message: z.string().max(1000).optional(),
});

export function oracleError(status: number, body: string): CloudError {
  let code = '';
  let message = '';
  try {
    const p = errorSchema.safeParse(JSON.parse(body));
    code = (p.success ? p.data.code : undefined) ?? '';
    message = (p.success ? p.data.message : undefined) ?? '';
  } catch {
    // Not JSON: keep the defaults.
  }
  if (status === 401 || code === 'NotAuthenticated') return new CloudError('Zugangsdaten ungültig');
  if (/out of host capacity/i.test(message))
    return new CloudError('Keine Kapazität beim Anbieter', true);
  if (code === 'LimitExceeded' || code === 'QuotaExceeded')
    return new CloudError('Kontingent der Region erschöpft');
  if (status === 404 && code === 'NotAuthorizedOrNotFound')
    return new CloudError('Keine Berechtigung beim Anbieter');
  if (status === 403 || code === 'NotAuthorized')
    return new CloudError('Keine Berechtigung beim Anbieter');
  if (code === 'IncorrectState' || code === 'Conflict')
    return new CloudError('Anbieter nicht erreichbar', true);
  return genericError(status);
}

/** Transient failures (409 while dependents go) before a network delete gives up. */
const DELETE_TRIES = 40;

const ocid = z.string().regex(/^ocid1\.[a-z0-9]+\.oc1\.[a-z0-9-]*\.[a-z0-9]{10,200}$/);
/** A stored or answered OCID, or the generic error (never a ZodError with the value). */
function ocidOf(v: unknown): string {
  const p = ocid.safeParse(v);
  if (!p.success) throw new CloudError(UNEXPECTED);
  return p.data;
}
const lifecycle = z.object({ id: ocid, lifecycleState: z.string().max(40) });

interface OciIdentity {
  tenancyId: string;
  userId: string;
  compartmentId: string;
  fingerprint: string;
  key: KeyObject;
}

/** Signing string and Authorization header of one request (exported for the tests). */
export function ociSignature(opts: {
  method: string;
  url: string;
  date: string;
  body: string | null;
  keyId: string;
  key: KeyObject;
}): Record<string, string> {
  const u = new URL(opts.url);
  const headers: Record<string, string> = { date: opts.date, host: u.host };
  const names = ['date', '(request-target)', 'host'];
  if (opts.body !== null) {
    headers['content-type'] = 'application/json';
    headers['content-length'] = String(Buffer.byteLength(opts.body, 'utf8'));
    headers['x-content-sha256'] = createHash('sha256').update(opts.body, 'utf8').digest('base64');
    names.push('content-length', 'content-type', 'x-content-sha256');
  }
  const target = `${opts.method.toLowerCase()} ${u.pathname}${u.search}`;
  const signing = names
    .map((n) =>
      n === '(request-target)' ? `(request-target): ${target}` : `${n}: ${headers[n] ?? ''}`,
    )
    .join('\n');
  const signature = createSign('RSA-SHA256').update(signing).sign(opts.key, 'base64');
  headers.authorization = `Signature version="1",keyId="${opts.keyId}",algorithm="rsa-sha256",headers="${names.join(' ')}",signature="${signature}"`;
  return headers;
}

export class OracleDriver extends ProviderDriver {
  readonly provider = 'oracle' as const;
  protected readonly mapError = oracleError;
  private readonly ads = new Map<string, string>();

  private identity(c: ProviderCredentials): OciIdentity {
    const t = ociTenancySchema.safeParse(c.tenancyId);
    const u = ociUserSchema.safeParse(c.userId);
    const comp = ociCompartmentSchema.safeParse(c.compartmentId);
    const fp = ociFingerprintSchema.safeParse(c.fingerprint);
    if (!t.success || !u.success || !comp.success || !fp.success)
      throw new CloudError('Zugangsdaten ungültig');
    let key: KeyObject;
    try {
      key = createPrivateKey({ key: c.secret, format: 'pem' });
    } catch {
      throw new CloudError('Zugangsdaten ungültig');
    }
    return {
      tenancyId: t.data,
      userId: u.data,
      compartmentId: comp.data,
      fingerprint: fp.data,
      key,
    };
  }

  private host(service: 'iaas' | 'identity', region: string): string {
    if (!isCloudRegion('oracle', region)) throw new CloudError(UNEXPECTED);
    return `https://${service}.${region}.oraclecloud.com/${OCI_API_VERSION}`;
  }

  private async api(
    c: ProviderCredentials,
    region: string,
    method: 'GET' | 'POST' | 'PUT' | 'DELETE',
    path: string,
    body?: unknown,
    service: 'iaas' | 'identity' = 'iaas',
  ): Promise<RawResponse> {
    const id = this.identity(c);
    const url = `${this.host(service, region)}${path}`;
    const text =
      method === 'POST' || method === 'PUT'
        ? body === undefined
          ? ''
          : JSON.stringify(body)
        : null;
    const headers = ociSignature({
      method,
      url,
      date: new Date(this.deps.now()).toUTCString(),
      body: text,
      keyId: `${id.tenancyId}/${id.userId}/${id.fingerprint}`,
      key: id.key,
    });
    // Host and Content-Length are signed but set by fetch itself (same values).
    const send = Object.fromEntries(
      Object.entries(headers).filter(([k]) => k !== 'host' && k !== 'content-length'),
    );
    return this.http.send(method, url, { ...send, accept: 'application/json' }, text ?? undefined);
  }

  private comp(c: ProviderCredentials): string {
    return encodeURIComponent(this.identity(c).compartmentId);
  }

  async test(c: ProviderCredentials): Promise<void> {
    await this.availabilityDomain(c, c.region, true);
  }

  /** No price API with this key: the static table (CLOUD_PRICE_TABLE_DATE). */
  protected liveSizes(): Promise<SizeOffer[] | null> {
    return Promise.resolve(null);
  }

  private async availabilityDomain(
    c: ProviderCredentials,
    region: string,
    fresh = false,
  ): Promise<string> {
    const hit = this.ads.get(region);
    if (hit && !fresh) return hit;
    const tenancy = encodeURIComponent(this.identity(c).tenancyId);
    const res = this.ok(
      await this.api(
        c,
        region,
        'GET',
        `/availabilityDomains?compartmentId=${tenancy}`,
        undefined,
        'identity',
      ),
      [200],
    );
    const p = z
      .array(z.object({ name: z.string().regex(/^[A-Za-z0-9:._-]{1,100}$/) }))
      .max(10)
      .safeParse(parseJson(res));
    if (!p.success || !p.data[0]) throw new CloudError(UNEXPECTED);
    this.ads.set(region, p.data[0].name);
    return p.data[0].name;
  }

  private async get(
    c: ProviderCredentials,
    m: MachineRef,
    path: string,
  ): Promise<z.infer<typeof lifecycle> | null> {
    const res = await this.api(c, m.region, 'GET', path);
    if (res.status === 404) return null;
    this.ok(res, [200]);
    const p = lifecycle.safeParse(parseJson(res));
    if (!p.success) throw new CloudError(UNEXPECTED);
    return p.data;
  }

  /**
   * Live (not terminated) resource with this display name **and** this machine's freeform
   * tag, or null. The name only narrows the list: without the tag nothing is adopted.
   */
  private async find(
    c: ProviderCredentials,
    m: MachineRef,
    list: string,
    name: string,
    extra = '',
  ): Promise<string | null> {
    const res = this.ok(
      await this.api(
        c,
        m.region,
        'GET',
        `/${list}?compartmentId=${this.comp(c)}&displayName=${encodeURIComponent(name)}${extra}&limit=20`,
      ),
      [200],
    );
    const p = z
      .array(
        lifecycle.extend({
          displayName: z.string().max(255).optional(),
          freeformTags: z.record(z.string(), z.string()).optional(),
        }),
      )
      .max(50)
      .safeParse(parseJson(res));
    if (!p.success) throw new CloudError(UNEXPECTED);
    const tag = machineTag(m);
    const hit = p.data.find(
      (x) =>
        x.displayName === name &&
        x.freeformTags?.[MACHINE_LABEL] === tag &&
        !/^TERMINAT|^DELET/.test(x.lifecycleState),
    );
    return hit?.id ?? null;
  }

  private async create(
    c: ProviderCredentials,
    m: MachineRef,
    list: string,
    ref: string,
    body: Record<string, unknown>,
  ): Promise<void> {
    const tagged = { ...body, freeformTags: { hz: 'cloud', [MACHINE_LABEL]: machineTag(m) } };
    const res = this.ok(await this.api(c, m.region, 'POST', `/${list}`, tagged), [200]);
    const p = lifecycle.safeParse(parseJson(res));
    if (!p.success) throw new CloudError(UNEXPECTED);
    m.saveRefs({ [ref]: p.data.id });
  }

  async provision(c: ProviderCredentials, m: MachineRef): Promise<ProvisionStep> {
    const name = resName(m);
    const compartmentId = this.identity(c).compartmentId;
    const r = m.refs;
    // 1. VCN
    if (!r.vcn) {
      const id = await this.find(c, m, 'vcns', name);
      if (id) m.saveRefs({ vcn: id });
      else
        return {
          kind: 'run',
          text: 'Netzwerk wird angelegt',
          run: () =>
            this.create(c, m, 'vcns', 'vcn', {
              compartmentId,
              cidrBlocks: [OCI_VCN_CIDR],
              displayName: name,
            }),
        };
    }
    const vcnId = ocidOf(m.refs.vcn);
    const vcnRes = this.ok(await this.api(c, m.region, 'GET', `/vcns/${idSeg(vcnId)}`), [200]);
    const vcn = lifecycle
      .extend({ defaultRouteTableId: ocid, defaultSecurityListId: ocid })
      .safeParse(parseJson(vcnRes));
    if (!vcn.success) throw new CloudError(UNEXPECTED);
    if (vcn.data.lifecycleState !== 'AVAILABLE') return { kind: 'wait' };
    // 2. internet gateway
    if (!m.refs.igw) {
      const id = await this.find(
        c,
        m,
        'internetGateways',
        name,
        `&vcnId=${encodeURIComponent(vcnId)}`,
      );
      if (id) m.saveRefs({ igw: id });
      else
        return {
          kind: 'run',
          text: 'Internet-Gateway wird angelegt',
          run: () =>
            this.create(c, m, 'internetGateways', 'igw', {
              compartmentId,
              vcnId,
              isEnabled: true,
              displayName: name,
            }),
        };
    }
    const igwId = ocidOf(m.refs.igw);
    // 3. default route to the gateway, 4. default security list without SSH
    if (m.refs.route !== '1') {
      return {
        kind: 'run',
        text: 'Route wird gesetzt',
        run: async () => {
          this.ok(
            await this.api(
              c,
              m.region,
              'PUT',
              `/routeTables/${idSeg(vcn.data.defaultRouteTableId)}`,
              {
                routeRules: [
                  {
                    destination: '0.0.0.0/0',
                    destinationType: 'CIDR_BLOCK',
                    networkEntityId: igwId,
                  },
                ],
              },
            ),
            [200],
          );
          m.saveRefs({ route: '1' });
        },
      };
    }
    if (m.refs.seclist !== '1') {
      return {
        kind: 'run',
        text: 'Standard-Firewall wird geschlossen',
        run: async () => {
          this.ok(
            await this.api(
              c,
              m.region,
              'PUT',
              `/securityLists/${idSeg(vcn.data.defaultSecurityListId)}`,
              {
                ingressSecurityRules: [],
                egressSecurityRules: [
                  {
                    destination: '0.0.0.0/0',
                    destinationType: 'CIDR_BLOCK',
                    protocol: 'all',
                    isStateless: false,
                  },
                ],
              },
            ),
            [200],
          );
          m.saveRefs({ seclist: '1' });
        },
      };
    }
    // 5. NSG for the game ports
    if (!m.refs.nsg) {
      const id = await this.find(
        c,
        m,
        'networkSecurityGroups',
        name,
        `&vcnId=${encodeURIComponent(vcnId)}`,
      );
      if (id) m.saveRefs({ nsg: id });
      else
        return {
          kind: 'run',
          text: 'Firewall wird angelegt',
          run: () =>
            this.create(c, m, 'networkSecurityGroups', 'nsg', {
              compartmentId,
              vcnId,
              displayName: name,
            }),
        };
    }
    // 6. subnet
    if (!m.refs.subnet) {
      const id = await this.find(c, m, 'subnets', name, `&vcnId=${encodeURIComponent(vcnId)}`);
      if (id) m.saveRefs({ subnet: id });
      else
        return {
          kind: 'run',
          text: 'Subnetz wird angelegt',
          run: () =>
            this.create(c, m, 'subnets', 'subnet', {
              compartmentId,
              vcnId,
              cidrBlock: OCI_SUBNET_CIDR,
              displayName: name,
              prohibitPublicIpOnVnic: false,
            }),
        };
    }
    const subnet = await this.get(c, m, `/subnets/${idSeg(ocidOf(m.refs.subnet))}`);
    if (!subnet) {
      m.saveRefs({ subnet: null });
      return { kind: 'wait' };
    }
    if (subnet.lifecycleState !== 'AVAILABLE') return { kind: 'wait' };
    // 7. instance
    const instanceId = await this.instanceId(c, m);
    if (instanceId === null) return { kind: 'create' };
    const inst = await this.get(c, m, `/instances/${idSeg(instanceId)}`);
    if (!inst || /^TERMINAT/.test(inst.lifecycleState)) {
      m.saveRefs({ instance: null });
      return { kind: 'create' };
    }
    if (inst.lifecycleState !== 'RUNNING') return { kind: 'wait' };
    return { kind: 'ready', publicIp: m.publicIp ? await this.publicIp(c, m, instanceId) : null };
  }

  private async instanceId(c: ProviderCredentials, m: MachineRef): Promise<string | null> {
    if (m.refs.instance) return m.refs.instance;
    const id = await this.find(c, m, 'instances', m.name);
    if (id) m.saveRefs({ instance: id });
    return id;
  }

  private async publicIp(
    c: ProviderCredentials,
    m: MachineRef,
    instanceId: string,
  ): Promise<string | null> {
    const res = this.ok(
      await this.api(
        c,
        m.region,
        'GET',
        `/vnicAttachments?compartmentId=${this.comp(c)}&instanceId=${encodeURIComponent(instanceId)}`,
      ),
      [200],
    );
    const p = z
      .array(z.object({ vnicId: ocid.optional(), lifecycleState: z.string().max(40) }))
      .max(20)
      .safeParse(parseJson(res));
    if (!p.success) throw new CloudError(UNEXPECTED);
    const vnicId = p.data.find((a) => a.lifecycleState === 'ATTACHED')?.vnicId;
    if (!vnicId) return null;
    const v = this.ok(await this.api(c, m.region, 'GET', `/vnics/${idSeg(vnicId)}`), [200]);
    const q = z.object({ publicIp: z.ipv4().optional() }).safeParse(parseJson(v));
    return q.success ? (q.data.publicIp ?? null) : null;
  }

  private async image(c: ProviderCredentials, m: MachineRef, shape: string): Promise<string> {
    if (m.refs.image) return ocidOf(m.refs.image);
    const q = [
      `compartmentId=${this.comp(c)}`,
      `operatingSystem=${encodeURIComponent('Canonical Ubuntu')}`,
      'operatingSystemVersion=24.04',
      `shape=${encodeURIComponent(shape)}`,
      'sortBy=TIMECREATED',
      'sortOrder=DESC',
      'limit=10',
    ].join('&');
    const res = this.ok(await this.api(c, m.region, 'GET', `/images?${q}`), [200]);
    const p = z
      .array(z.object({ id: ocid, displayName: z.string().max(255) }))
      .max(50)
      .safeParse(parseJson(res));
    if (!p.success) throw new CloudError(UNEXPECTED);
    const img = p.data.find((i) => !/aarch64|minimal|gpu/i.test(i.displayName));
    if (!img) throw new CloudError('Kein passendes Ubuntu-Image gefunden');
    m.saveRefs({ image: img.id });
    return img.id;
  }

  async createVm(c: ProviderCredentials, m: MachineRef, spec: CreateSpec): Promise<void> {
    const shape = OCI_SHAPES[m.size];
    if (!shape) throw new CloudError(UNEXPECTED);
    const ad = await this.availabilityDomain(c, m.region);
    const imageId = await this.image(c, m, shape.shape);
    const subnetId = ocidOf(m.refs.subnet);
    const nsgId = ocidOf(m.refs.nsg);
    await this.create(c, m, 'instances', 'instance', {
      availabilityDomain: ad,
      compartmentId: this.identity(c).compartmentId,
      displayName: m.name,
      shape: shape.shape,
      ...(shape.ocpus !== null
        ? { shapeConfig: { ocpus: shape.ocpus, memoryInGBs: shape.memoryGb } }
        : {}),
      sourceDetails: { sourceType: 'image', imageId, bootVolumeSizeInGBs: m.diskGb },
      createVnicDetails: { subnetId, assignPublicIp: true, nsgIds: [nsgId], displayName: m.name },
      metadata: {
        ssh_authorized_keys: throwawaySshPublicKey(),
        user_data: Buffer.from(spec.userData, 'utf8').toString('base64'),
      },
    });
  }

  async power(c: ProviderCredentials, m: MachineRef): Promise<Power> {
    const id = await this.instanceId(c, m);
    if (id === null) return null;
    const inst = await this.get(c, m, `/instances/${idSeg(id)}`);
    if (!inst) return null;
    switch (inst.lifecycleState) {
      case 'RUNNING':
        return 'running';
      case 'STOPPED':
        return 'off';
      case 'STOPPING':
        return 'stopping';
      case 'STARTING':
      case 'PROVISIONING':
        return 'starting';
      case 'TERMINATING':
      case 'TERMINATED':
        return null;
      default:
        return 'other';
    }
  }

  private async action(
    c: ProviderCredentials,
    m: MachineRef,
    action: 'START' | 'SOFTSTOP',
  ): Promise<void> {
    const id = await this.instanceId(c, m);
    if (id === null) throw new CloudError(UNEXPECTED);
    this.ok(await this.api(c, m.region, 'POST', `/instances/${idSeg(id)}?action=${action}`), [200]);
  }

  start(c: ProviderCredentials, m: MachineRef): Promise<void> {
    return this.action(c, m, 'START');
  }

  /** SOFTSTOP: Oracle reports STOPPING until it is off (the service waits for it). */
  stop(c: ProviderCredentials, m: MachineRef): Promise<void> {
    return this.action(c, m, 'SOFTSTOP');
  }

  async firewall(c: ProviderCredentials, m: MachineRef, rules: readonly NsgRule[]): Promise<void> {
    const nsg = m.refs.nsg;
    if (!nsg) throw new CloudError(UNEXPECTED);
    const base = `/networkSecurityGroups/${idSeg(ocidOf(nsg))}`;
    const res = this.ok(
      await this.api(c, m.region, 'GET', `${base}/securityRules?direction=INGRESS&limit=500`),
      [200],
    );
    const p = z
      .array(
        z.object({
          id: z.string().regex(/^[A-Za-z0-9]{1,40}$/),
          direction: z.string().max(10),
          protocol: z.string().max(10),
          tcpOptions: z
            .object({
              destinationPortRange: z.object({ min: z.number(), max: z.number() }).optional(),
            })
            .optional(),
          udpOptions: z
            .object({
              destinationPortRange: z.object({ min: z.number(), max: z.number() }).optional(),
            })
            .optional(),
        }),
      )
      .max(1000)
      .safeParse(parseJson(res));
    if (!p.success) throw new CloudError(UNEXPECTED);
    const want = new Map(
      nsgRules(rules).map((r) => [`${r.proto === 'tcp' ? '6' : '17'}/${r.port}`, r]),
    );
    const remove: string[] = [];
    for (const have of p.data) {
      if (have.direction !== 'INGRESS') continue;
      const range = (have.protocol === '6' ? have.tcpOptions : have.udpOptions)
        ?.destinationPortRange;
      const k = range && range.min === range.max ? `${have.protocol}/${range.min}` : '';
      if (k !== '' && want.has(k)) want.delete(k);
      else remove.push(have.id);
    }
    if (remove.length > 0) {
      this.ok(
        await this.api(c, m.region, 'POST', `${base}/actions/removeSecurityRules`, {
          securityRuleIds: remove,
        }),
        [200, 204],
      );
    }
    if (want.size > 0) {
      this.ok(
        await this.api(c, m.region, 'POST', `${base}/actions/addSecurityRules`, {
          securityRules: [...want.values()].map((r) => {
            const range = { destinationPortRange: { min: r.port, max: r.port } };
            return {
              direction: 'INGRESS',
              protocol: r.proto === 'tcp' ? '6' : '17',
              source: '0.0.0.0/0',
              sourceType: 'CIDR_BLOCK',
              isStateless: false,
              description: `hz-game-${r.proto}-${r.port}`,
              ...(r.proto === 'tcp' ? { tcpOptions: range } : { udpOptions: range }),
            };
          }),
        }),
        [200],
      );
    }
  }

  async deleteStep(c: ProviderCredentials, m: MachineRef): Promise<DeleteStep> {
    const id = await this.instanceId(c, m);
    if (id !== null) {
      const inst = await this.get(c, m, `/instances/${idSeg(id)}`);
      if (inst && inst.lifecycleState !== 'TERMINATED') {
        if (inst.lifecycleState === 'TERMINATING')
          return { kind: 'wait', text: 'Instanz', vmGone: false };
        return {
          kind: 'run',
          text: 'Instanz',
          vmGone: false,
          run: async () => {
            const res = await this.api(
              c,
              m.region,
              'DELETE',
              `/instances/${idSeg(id)}?preserveBootVolume=false`,
            );
            if (res.status !== 404) this.ok(res, [204, 200]);
          },
        };
      }
      m.saveRefs({ instance: null });
    }
    // Lost refs (crash between create and save): find leftovers by the machine tag once.
    if (m.refs.swept !== '1') await this.sweep(c, m);
    // Network in reverse order; a 409 while dependents are still going is transient, but
    // after DELETE_TRIES of them the machine fails with a crit alert instead of looping.
    const del = (text: string, ref: string, path: string): DeleteStep => ({
      kind: 'run',
      text,
      vmGone: true,
      run: async () => {
        const tries = Number(m.refs.delTries ?? '0');
        if (tries >= DELETE_TRIES) throw new CloudError('Löschen beim Anbieter hängt fest');
        try {
          const res = await this.api(c, m.region, 'DELETE', path);
          if (res.status !== 404) this.ok(res, [204, 200]);
        } catch (err) {
          if (err instanceof CloudError && err.transient)
            m.saveRefs({ delTries: String(tries + 1) });
          throw err;
        }
        m.saveRefs({ [ref]: null, delTries: null });
      },
    });
    if (m.refs.subnet) return del('Subnetz', 'subnet', `/subnets/${idSeg(ocidOf(m.refs.subnet))}`);
    if (m.refs.nsg)
      return del('Firewall', 'nsg', `/networkSecurityGroups/${idSeg(ocidOf(m.refs.nsg))}`);
    if (m.refs.vcn && m.refs.route === '1') {
      // The gateway can only go once no route points at it.
      const vcnId = ocidOf(m.refs.vcn);
      return {
        kind: 'run',
        text: 'Route',
        vmGone: true,
        run: async () => {
          const res = await this.api(c, m.region, 'GET', `/vcns/${idSeg(vcnId)}`);
          if (res.status === 200) {
            const v = z.object({ defaultRouteTableId: ocid }).safeParse(parseJson(res));
            if (v.success) {
              this.ok(
                await this.api(
                  c,
                  m.region,
                  'PUT',
                  `/routeTables/${idSeg(v.data.defaultRouteTableId)}`,
                  { routeRules: [] },
                ),
                [200],
              );
            }
          }
          m.saveRefs({ route: null });
        },
      };
    }
    if (m.refs.igw)
      return del('Internet-Gateway', 'igw', `/internetGateways/${idSeg(ocidOf(m.refs.igw))}`);
    if (m.refs.vcn) return del('Netzwerk', 'vcn', `/vcns/${idSeg(ocidOf(m.refs.vcn))}`);
    return { kind: 'gone' };
  }

  /** Fills missing network refs from resources that carry this machine's tag (never by name alone). */
  private async sweep(c: ProviderCredentials, m: MachineRef): Promise<void> {
    const name = resName(m);
    const vcn = m.refs.vcn ?? (await this.find(c, m, 'vcns', name));
    if (vcn) {
      const inVcn = `&vcnId=${encodeURIComponent(vcn)}`;
      const patch: Record<string, string> = { vcn };
      if (!m.refs.subnet) {
        const id = await this.find(c, m, 'subnets', name, inVcn);
        if (id) patch.subnet = id;
      }
      if (!m.refs.nsg) {
        const id = await this.find(c, m, 'networkSecurityGroups', name, inVcn);
        if (id) patch.nsg = id;
      }
      if (!m.refs.igw) {
        const id = await this.find(c, m, 'internetGateways', name, inVcn);
        // The default route may point at it: clear it before the gateway goes.
        if (id) {
          patch.igw = id;
          patch.route = '1';
        }
      }
      m.saveRefs(patch);
    }
    m.saveRefs({ swept: '1' });
  }
}
