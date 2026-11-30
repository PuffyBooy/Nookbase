import { azureDiskTypeSchema, azureRegionSchema, type CloudErrorText } from '@hz/shared';
import type { AzureClient, AzureCredentials, NsgRule } from './azure.js';
import type {
  CloudDriver,
  CreateSpec,
  DeleteStep,
  MachineRef,
  Power,
  ProvisionStep,
  Readable,
} from './driver.js';
import type { AzureAccountStore } from './store.js';

const DELETE_TEXT = {
  vm: 'VM',
  nic: 'Netzwerkkarte',
  ip: 'öffentliche IP',
  nsg: 'Firewall',
  disk: 'Festplatte',
} as const;

/**
 * M33: the M22 Azure flow behind the common driver interface. Every Azure call and
 * its order is unchanged (VNet, NSG, IP, NIC, VM; delete VM, NIC, IP, NSG, disk).
 */
export class AzureDriver implements CloudDriver<AzureCredentials> {
  readonly provider = 'azure' as const;
  readonly label = 'Azure';

  constructor(
    readonly client: AzureClient,
    private readonly store: AzureAccountStore,
  ) {}

  credentials(): Readable<AzureCredentials> {
    return this.store.credentials();
  }

  dropToken(): void {
    this.client.dropToken();
  }

  markOk(): void {
    this.store.markOk();
  }

  markError(text: CloudErrorText): void {
    this.store.markError(text);
  }

  async provision(c: AzureCredentials, m: MachineRef): Promise<ProvisionStep> {
    const az = this.client;
    const region = azureRegionSchema.parse(m.region);
    const steps: ('vnet' | 'nsg' | 'ip' | 'nic' | 'vm')[] = m.publicIp
      ? ['vnet', 'nsg', 'ip', 'nic', 'vm']
      : ['vnet', 'nsg', 'nic', 'vm'];
    for (const kind of steps) {
      const ps = await az.provisioningState(c, kind, m.name, region);
      if (ps === 'Failed' || ps === 'Canceled') return { kind: 'failed' };
      if (ps === 'InProgress') return { kind: 'wait' };
      if (ps === 'Succeeded') continue;
      switch (kind) {
        case 'vnet':
          return { kind: 'run', text: 'Netzwerk wird angelegt', run: () => az.putVnet(c, region) };
        case 'nsg':
          return {
            kind: 'run',
            text: 'Firewall wird angelegt',
            run: () => az.putNsg(c, m.name, region, []),
          };
        case 'ip':
          return {
            kind: 'run',
            text: 'Öffentliche IP wird angelegt',
            run: () => az.putPublicIp(c, m.name, region),
          };
        case 'nic':
          return {
            kind: 'run',
            text: 'Netzwerkkarte wird angelegt',
            run: () => az.putNic(c, m.name, region, m.publicIp),
          };
        case 'vm':
          return { kind: 'create' };
      }
    }
    const ip = m.publicIp ? await az.publicIpAddress(c, m.name, region) : null;
    return { kind: 'ready', publicIp: ip };
  }

  async createVm(c: AzureCredentials, m: MachineRef, spec: CreateSpec): Promise<void> {
    await this.client.putVm(c, {
      name: m.name,
      region: azureRegionSchema.parse(m.region),
      size: m.size,
      diskType: azureDiskTypeSchema.parse(m.diskType),
      diskGb: m.diskGb,
      publicIp: m.publicIp,
      customData: Buffer.from(spec.userData, 'utf8').toString('base64'),
    });
  }

  async power(c: AzureCredentials, m: MachineRef): Promise<Power> {
    const ps = await this.client.powerState(c, m.name, azureRegionSchema.parse(m.region));
    switch (ps) {
      case null:
        return null;
      case 'running':
        return 'running';
      case 'starting':
        return 'starting';
      case 'deallocating':
        return 'stopping';
      case 'deallocated':
        return 'off';
      default:
        // stopping / stopped (powered off but still billed) / unknown: deallocate.
        return 'other';
    }
  }

  start(c: AzureCredentials, m: MachineRef): Promise<void> {
    return this.client.start(c, m.name, azureRegionSchema.parse(m.region));
  }

  stop(c: AzureCredentials, m: MachineRef): Promise<void> {
    return this.client.deallocate(c, m.name, azureRegionSchema.parse(m.region));
  }

  firewall(c: AzureCredentials, m: MachineRef, rules: readonly NsgRule[]): Promise<void> {
    return this.client.putNsg(c, m.name, azureRegionSchema.parse(m.region), rules);
  }

  async deleteStep(c: AzureCredentials, m: MachineRef): Promise<DeleteStep> {
    const az = this.client;
    const region = azureRegionSchema.parse(m.region);
    for (const kind of ['vm', 'nic', 'ip', 'nsg', 'disk'] as const) {
      const ps = await az.provisioningState(c, kind, m.name, region);
      if (ps === null) continue;
      const text = DELETE_TEXT[kind];
      // Past the VM in this loop: the VM is gone, nothing runs any more.
      const vmGone = kind !== 'vm';
      if (ps === 'InProgress') return { kind: 'wait', text, vmGone };
      return {
        kind: 'run',
        text,
        vmGone,
        run: async () => {
          await az.remove(c, kind, m.name, region);
        },
      };
    }
    return { kind: 'gone' };
  }
}
