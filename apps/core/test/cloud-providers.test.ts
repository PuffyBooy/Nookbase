import { afterEach, describe, expect, it } from 'vitest';
import {
  CLOUD_EXTRA_PROVIDERS,
  cloudOverviewSchema,
  cloudProviderPricesResponseSchema,
  type CloudExtraProvider,
} from '@hz/shared';
import { until, withStepUp } from './agent-helpers.js';
import { cloudTick, machineOf, MC_GAME, pass, req, SimAgent, untilState } from './cloud-helpers.js';
import {
  MC_SIZE,
  orderAt,
  runningAt,
  withProviders,
  type ProviderSetup,
} from './cloud-providers-helpers.js';

let s: ProviderSetup | null = null;
let agents: SimAgent[] = [];

afterEach(async () => {
  for (const a of agents) await a.disconnect();
  agents = [];
  await s?.t.app.close();
  s = null;
});

async function setup(): Promise<ProviderSetup> {
  s = await withProviders();
  return s;
}

const PORTS: Record<CloudExtraProvider, (c: ProviderSetup, name: string) => string[]> = {
  hetzner: (c, n) => c.clouds.firewallPorts(n),
  digitalocean: (c, n) => c.clouds.firewallPorts(n),
  vultr: (c, n) => c.clouds.vultrPorts(n),
  oracle: (c, n) => c.clouds.ociPorts(n),
};

describe('M33 cloud providers', { timeout: 90_000 }, () => {
  it('prices: live lists drop ARM and giant sizes, Oracle uses the dated static table', async () => {
    const c = await setup();
    const hz = cloudProviderPricesResponseSchema.parse(
      (await req(c, 'GET', '/api/cloud/hetzner/prices')).json(),
    );
    expect(hz.sizes.map((x) => x.size)).toEqual(['cx23', 'cx33']);
    expect(hz.fetchedAt).not.toBeNull();
    expect(hz.billedWhileOff).toBe(true);
    // Hetzner: monthly cap and the IPv4 (0,50 € a month).
    expect(hz.sizes[0]?.cost.fullMonthEur).toBe(3.99);
    const dO = cloudProviderPricesResponseSchema.parse(
      (await req(c, 'GET', '/api/cloud/digitalocean/prices')).json(),
    );
    expect(dO.sizes.map((x) => x.size)).toEqual(['s-2vcpu-4gb', 's-4vcpu-8gb']);
    const vu = cloudProviderPricesResponseSchema.parse(
      (await req(c, 'GET', '/api/cloud/vultr/prices?region=ams')).json(),
    );
    expect(vu.region).toBe('ams');
    expect(vu.sizes).toHaveLength(2);
    const oci = cloudProviderPricesResponseSchema.parse(
      (await req(c, 'GET', '/api/cloud/oracle/prices')).json(),
    );
    expect(oci.fetchedAt).toBeNull();
    expect(oci.priceDate).toBe('2026-11-27');
    expect(oci.billedWhileOff).toBe(false);
    expect(oci.sizes.find((x) => x.size === 'E2.1.Micro')?.freeTier).toBe(true);
    expect((await req(c, 'GET', '/api/cloud/hetzner/prices?region=ash')).statusCode).toBe(400);
  });

  for (const p of CLOUD_EXTRA_PROVIDERS) {
    it(`${p}: order with Minecraft, agent joins over Tailscale, firewall = game port, sleep, wake, delete`, async () => {
      const c = await setup();
      const m = await orderAt(c, p, { game: MC_GAME });
      expect(m.provider).toBe(p);
      await untilState(c, m.id, 'installing', undefined, 40);
      const doc = c.clouds.cloudInit(m.name);
      expect(doc).toContain('tailscale up --auth-key=file:');
      // The metadata service (with the user data) is closed for containers.
      expect(doc).toContain('-d 169.254.169.254/32 -j DROP');
      const code = c.clouds.onboardingCode(m.name);
      expect(code).toMatch(/^[2-9A-Z]{4}-[2-9A-Z]{4}$/);
      const agent = new SimAgent(m.name);
      agents.push(agent);
      await agent.enroll(c, code ?? '');
      await until(() => c.t.app.hzCore.hub.isConnected(agent.serverId));
      await untilState(c, m.id, 'running', agent);
      await cloudTick(c, 5_000, agent);
      await c.t.app.hzCore.games.idle();
      const running = machineOf(c, m.id);
      expect(running.gameIds).toHaveLength(1);
      expect(running.publicIp).toMatch(/^203\.0\.113\.\d+$/);
      await cloudTick(c, 5_000, agent);
      expect(PORTS[p](c, m.name)).toEqual(['tcp/25565']);
      // Sleep: game stopped, idle time over, provider stop, agent gone with the VM.
      const gameId = running.gameIds[0] ?? '';
      expect((await req(c, 'POST', `/api/games/${gameId}/stop`)).statusCode).toBe(200);
      c.clouds.onPower = (vm, state) => {
        if (vm.name === m.name && state === 'off') void agent.disconnect();
      };
      await pass(c, 16 * 60_000, agent);
      await untilState(c, m.id, 'deallocated');
      expect(c.clouds.vmByName(m.name)?.status).toBe('off');
      // Wake from the cloud page.
      expect((await req(c, 'POST', `/api/cloud/machines/${m.id}/start`, {})).statusCode).toBe(202);
      for (let i = 0; i < 10 && c.clouds.vmByName(m.name)?.status !== 'running'; i++)
        await cloudTick(c);
      await agent.reconnect(c);
      await untilState(c, m.id, 'running', agent, 30);
      expect(c.clouds.vmByName(m.name)?.status).toBe('running');
      // Delete: the game first, then step-up and name.
      const del = await withStepUp(c.t, () =>
        req(c, 'DELETE', `/api/games/${gameId}`, { confirmName: 'survival' }),
      );
      expect([200, 202, 204]).toContain(del.statusCode);
      await c.t.app.hzCore.games.idle();
      await until(() => machineOf(c, m.id).gameIds.length === 0);
      const gone = await withStepUp(c.t, () =>
        req(c, 'DELETE', `/api/cloud/machines/${m.id}`, { confirmName: m.name }),
      );
      expect(gone.statusCode).toBe(202);
      for (let i = 0; i < 40 && c.t.app.hzCore.cloud.overview().machines.length > 0; i++)
        await cloudTick(c, 5_000);
      expect(c.t.app.hzCore.cloud.overview().machines).toHaveLength(0);
      expect(c.clouds.vmByName(m.name)).toBeUndefined();
      expect(
        [...c.clouds.firewalls.values()].filter((f) => f.name === `hz-${m.name}`),
      ).toHaveLength(0);
      expect([...c.clouds.sshKeys.values()].filter((k) => k.name === `hz-${m.name}`)).toHaveLength(
        0,
      );
      if (p === 'oracle') expect(c.clouds.oci_.size).toBe(0);
    });
  }

  it('overview lists the enabled providers without secrets; budget per provider', async () => {
    const c = await setup();
    await runningAt(c, 'hetzner').then(({ agent }) => agents.push(agent));
    const o = cloudOverviewSchema.parse((await req(c, 'GET', '/api/cloud')).json());
    expect(o.providers.map((p) => p.provider)).toEqual([
      'hetzner',
      'digitalocean',
      'vultr',
      'oracle',
    ]);
    expect(o.providers.every((p) => p.secretSet && p.status !== 'error')).toBe(true);
    expect(o.budget.byProvider).toEqual([
      expect.objectContaining({ provider: 'hetzner', machines: 1 }),
    ]);
    const m = o.machines[0];
    expect(m?.billedWhileOff).toBe(true);
    expect(m?.vcpus).toBe(4);
    expect(m?.ramGb).toBe(8);
    expect(m?.diskType).toBe('included');
  });

  it('size outside the allowed list or with too little RAM is refused; Oracle boot volume costs', async () => {
    const c = await setup();
    const put = await req(c, 'PUT', '/api/cloud/hetzner', { allowedSizes: ['cx33'] });
    expect(put.statusCode).toBe(200);
    const res = await req(c, 'POST', '/api/cloud/machines', {
      provider: 'hetzner',
      name: 'hz-small',
      size: 'cx23',
      confirmEurPerHour: 0.0067,
    });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({
      message: 'Diese Größe ist in den Einstellungen nicht freigegeben',
    });
    const ram = await req(c, 'POST', '/api/cloud/machines', {
      provider: 'oracle',
      name: 'hz-micro',
      size: 'E2.1.Micro',
      confirmEurPerHour: 0,
      game: MC_GAME,
    });
    expect(ram.statusCode).toBe(409);
    expect(ram.json()).toMatchObject({
      message: 'Zu wenig RAM für das Spiel, empfohlen: E4.Flex-1-8',
    });
    const oci = cloudProviderPricesResponseSchema.parse(
      (await req(c, 'GET', '/api/cloud/oracle/prices?diskGb=100')).json(),
    );
    const e4 = oci.sizes.find((x) => x.size === 'E4.Flex-1-8');
    expect(e4?.cost.sleepingEurPerMonth).toBeCloseTo(100 * 0.0425 * 0.86, 1);
    expect(MC_SIZE.oracle).toBe('E4.Flex-1-8');
  });
});
