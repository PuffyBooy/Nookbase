import type { CloudExtraProvider, CloudMachine, Modules } from '@hz/shared';
import { cloudMachineResponseSchema, cloudProviderPricesResponseSchema } from '@hz/shared';
import { FakeAzure, FAKE_TAILSCALE_KEY } from '../../../e2e/helpers/fake-azure.js';
import { listen, until, withStepUp } from './agent-helpers.js';
import { req, SimAgent, untilState, type CloudSetup } from './cloud-helpers.js';
import {
  FAKE_DO_TOKEN,
  FAKE_HETZNER_TOKEN,
  FAKE_OCI_COMPARTMENT,
  FAKE_OCI_TENANCY,
  FAKE_OCI_USER,
  FAKE_VULTR_KEY,
  FakeClouds,
} from './fake-clouds.js';
import { FIXTURE_TEMPLATES } from './games-helpers.js';
import { authHeaders, completeSetup, makeApp } from './helpers.js';

export interface ProviderSetup extends CloudSetup {
  clouds: FakeClouds;
}

export const ALL_PROVIDER_MODULES = {
  cloud: true,
  games: true,
  cloudhetzner: true,
  clouddigitalocean: true,
  cloudvultr: true,
  cloudoracle: true,
} as const;

/** App with cloud, games and every provider module on, Azure + the fake providers as transport. */
export async function withProviders(
  opts: { modules?: Partial<Modules>; captureLogs?: boolean; accounts?: boolean } = {},
): Promise<ProviderSetup> {
  const azure = new FakeAzure();
  const clouds = new FakeClouds();
  const fetch = (url: string, init: RequestInit): Promise<Response> => {
    const host = new URL(url).host;
    return /azure\.com$|microsoftonline\.com$/.test(host)
      ? azure.fetch(url, init)
      : clouds.fetch(url, init);
  };
  const t = await makeApp({
    env: { HZ_GAME_TEMPLATES_DIR: FIXTURE_TEMPLATES },
    modules: { ...ALL_PROVIDER_MODULES, ...opts.modules },
    cloudFetch: fetch,
    ...(opts.captureLogs ? { captureLogs: true } : {}),
  });
  const admin = await completeSetup(t);
  const url = await listen(t);
  const s: ProviderSetup = { t, url, ...admin, headers: authHeaders(admin.cookie), azure, clouds };
  if (opts.accounts !== false) {
    const ts = await withStepUp(t, () =>
      req(s, 'PUT', '/api/cloud/tailscale', { tailscaleAuthKey: FAKE_TAILSCALE_KEY }),
    );
    if (ts.statusCode !== 200) throw new Error(`tailscale ${ts.statusCode} ${ts.body}`);
    for (const p of ['hetzner', 'digitalocean', 'vultr', 'oracle'] as const)
      await setProvider(s, p);
  }
  return s;
}

export function accountBody(s: ProviderSetup, p: CloudExtraProvider): Record<string, unknown> {
  switch (p) {
    case 'hetzner':
      return { apiToken: FAKE_HETZNER_TOKEN, region: 'fsn1' };
    case 'digitalocean':
      return { apiToken: FAKE_DO_TOKEN, region: 'fra1' };
    case 'vultr':
      return { apiToken: FAKE_VULTR_KEY, region: 'fra' };
    case 'oracle':
      return {
        tenancyId: FAKE_OCI_TENANCY,
        userId: FAKE_OCI_USER,
        compartmentId: FAKE_OCI_COMPARTMENT,
        privateKey: s.clouds.oci.pem,
        region: 'eu-frankfurt-1',
      };
  }
}

export async function setProvider(
  s: ProviderSetup,
  p: CloudExtraProvider,
  over: Record<string, unknown> = {},
): Promise<void> {
  const res = await withStepUp(s.t, () =>
    req(s, 'PUT', `/api/cloud/${p}`, { ...accountBody(s, p), ...over }),
  );
  if (res.statusCode !== 200) throw new Error(`${p} account ${res.statusCode} ${res.body}`);
}

/** Size with enough RAM for Minecraft (4 GB + OS) at each provider. */
export const MC_SIZE: Record<CloudExtraProvider, string> = {
  hetzner: 'cx33',
  digitalocean: 's-4vcpu-8gb',
  vultr: 'vc2-4c-8gb',
  oracle: 'E4.Flex-1-8',
};

export async function priceOf(
  s: ProviderSetup,
  p: CloudExtraProvider,
  size: string,
  query = '',
): Promise<number> {
  const res = await req(s, 'GET', `/api/cloud/${p}/prices${query}`);
  if (res.statusCode !== 200) throw new Error(`prices ${res.statusCode} ${res.body}`);
  const offer = cloudProviderPricesResponseSchema
    .parse(res.json())
    .sizes.find((x) => x.size === size);
  if (!offer) throw new Error(`no size ${size}`);
  return offer.cost.runningEurPerHour;
}

export async function orderAt(
  s: ProviderSetup,
  p: CloudExtraProvider,
  over: Record<string, unknown> = {},
): Promise<CloudMachine> {
  const size = (over.size as string | undefined) ?? MC_SIZE[p];
  const body = {
    provider: p,
    name: `hz-${p.slice(0, 6)}`,
    size,
    confirmEurPerHour: await priceOf(s, p, size),
    ...over,
  };
  const res = await req(s, 'POST', '/api/cloud/machines', body);
  if (res.statusCode !== 202) throw new Error(`order ${res.statusCode} ${res.body}`);
  return cloudMachineResponseSchema.parse(res.json()).machine;
}

/** Ordered, agent enrolled, running (no game). */
export async function runningAt(
  s: ProviderSetup,
  p: CloudExtraProvider,
  over: Record<string, unknown> = {},
): Promise<{ machine: CloudMachine; agent: SimAgent }> {
  const m = await orderAt(s, p, over);
  await untilState(s, m.id, 'installing', undefined, 40);
  const code = s.clouds.onboardingCode(m.name);
  if (!code) throw new Error('no code in cloud-init');
  const agent = new SimAgent(m.name);
  await agent.enroll(s, code);
  await until(() => s.t.app.hzCore.hub.isConnected(agent.serverId));
  const machine = await untilState(s, m.id, 'running', agent);
  return { machine, agent };
}
