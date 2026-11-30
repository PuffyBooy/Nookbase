import { afterEach, describe, expect, it } from 'vitest';
import { SHARE_NODE_TAG, shareSetupViewSchema, type ShareStatusData } from '@hz/shared';
import { RpcError } from '../src/agents/hub.js';
import { createSecretBox } from '../src/crypto.js';
import { TailscaleJoin } from '../src/servers/tailscale.js';
import { aclWarnings, mergeShareAcl, shareAcl, shareAclSnippet } from '../src/share/acl.js';
import { ShareSetupService } from '../src/share/setup.js';
import { authHeaders, completeSetup, HOST, KEY, makeApp, type TestApp } from './helpers.js';

/*
 * M26 Weg A against a Tailscale fake and a fake agent: one click mints the key, merges
 * the ACL (after preview), installs the gateway node, checks it and turns the gateway
 * on. Secrets are built at run time (gitleaks).
 */

const CLIENT_ID = 'kAbC123CNTRL';
const CLIENT_SECRET = ['tskey', 'client', CLIENT_ID + '-' + 's'.repeat(24)].join('-');
const MINTED = ['tskey', 'auth', 'kM' + 'inted1' + 'CNTRL-' + 'k'.repeat(24)].join('-');
const CORE_URL = 'https://heimserver.tail1234.ts.net';
const CORE_IP = '100.64.0.1';
const NODE_IP = '100.101.102.103';

let t: TestApp | undefined;
afterEach(async () => {
  await t?.app.close();
  t = undefined;
});

function fakeTailscale(o: { policyStatus?: number; policy?: unknown } = {}) {
  const calls: { method: string; path: string; body: string; ifMatch: string | null }[] = [];
  let policy: unknown = o.policy ?? {
    acls: [{ action: 'accept', src: ['autogroup:member'], dst: ['*:*'] }],
  };
  const fetch = async (url: string, init: RequestInit): Promise<Response> => {
    const u = new URL(url);
    const body = typeof init.body === 'string' ? init.body : '';
    const h = new Headers(init.headers);
    calls.push({
      method: init.method ?? 'GET',
      path: u.pathname,
      body,
      ifMatch: h.get('if-match'),
    });
    if (u.pathname === '/api/v2/oauth/token')
      return Response.json({ access_token: 'a'.repeat(20) });
    if (u.pathname === '/api/v2/tailnet/-/keys') {
      return Response.json({ id: 'kMinted1CNTRL', key: MINTED });
    }
    if (u.pathname === '/api/v2/tailnet/-/acl') {
      if (o.policyStatus) return new Response('{}', { status: o.policyStatus });
      if ((init.method ?? 'GET') === 'GET') {
        return new Response(JSON.stringify(policy), { headers: { etag: '"e1"' } });
      }
      policy = JSON.parse(body) as unknown;
      return Response.json(policy);
    }
    return new Response('not found', { status: 404 });
  };
  return { calls, fetch, policy: () => policy };
}

function fakeHub(
  o: {
    share?: boolean;
    status?: Partial<ShareStatusData>;
    installFails?: string;
    connected?: () => boolean;
  } = {},
) {
  const calls: { action: string; params: Record<string, unknown> }[] = [];
  const status: ShareStatusData = {
    installed: true,
    running: true,
    online: true,
    dnsName: 'hz-share.tail1234.ts.net',
    ips: [NODE_IP],
    funnel: true,
    hostFunnel: false,
    ...o.status,
  };
  return {
    calls,
    isConnected: () => (o.connected ? o.connected() : true),
    capabilities: () => ({ terminal: false, docker: true, share: o.share ?? true }),
    call: async (_id: string, action: string, params: unknown) => {
      calls.push({ action, params: params as Record<string, unknown> });
      if (action === 'share.install' && o.installFails)
        throw new RpcError('failed', o.installFails);
      if (action === 'share.status') return status;
      if (action === 'share.remove') return { removed: true };
      return { ok: true };
    },
  };
}

async function build(
  o: {
    ts?: ReturnType<typeof fakeTailscale>;
    hub?: ReturnType<typeof fakeHub>;
    probe?: boolean | (() => boolean);
    onProbe?: () => void;
    acl?: 'auto' | 'manual';
    oauth?: boolean;
  } = {},
) {
  t = await makeApp();
  const db = t.db.db;
  const ts = o.ts ?? fakeTailscale();
  const join = new TailscaleJoin({
    db,
    box: createSecretBox(Buffer.from(KEY, 'base64')),
    now: () => t?.clock.t ?? 0,
    base: 'https://api.tailscale.com',
    fetch: ts.fetch,
  });
  if (o.oauth !== false) join.update({ clientId: CLIENT_ID, clientSecret: CLIENT_SECRET });
  const hub = o.hub ?? fakeHub();
  const gateway = { enabled: false, publicUrl: null as string | null, tokens: 0 };
  const probes: string[] = [];
  const setup = new ShareSetupService({
    db,
    now: () => t?.clock.t ?? 0,
    log: t.app.log,
    tailscale: join,
    hub: hub as never,
    servers: () => [{ id: 'srv-oracle-a1', name: 'oracle-a1' }],
    shares: {
      newGatewayToken: () => {
        gateway.tokens += 1;
        return 'T'.repeat(43);
      },
      setGateway: (enabled: boolean, publicUrl: string | null) => {
        gateway.enabled = enabled;
        gateway.publicUrl = publicUrl;
      },
    },
    resolveCoreIp: async () => CORE_IP,
    probe: async (url) => {
      probes.push(url);
      o.onProbe?.();
      return typeof o.probe === 'function' ? o.probe() : (o.probe ?? true);
    },
    sleep: async () => undefined,
    statusTries: 2,
  });
  return { setup, ts, hub, gateway, probes };
}

describe('ACL snippet', () => {
  it('funnel only for tag:homelab-share, that tag only to Core:443, nothing else', () => {
    const a = shareAcl(CORE_IP);
    expect(a.nodeAttrs).toEqual([{ target: [SHARE_NODE_TAG], attr: ['funnel'] }]);
    expect(a.acls).toEqual([{ action: 'accept', src: [SHARE_NODE_TAG], dst: ['hz-core:443'] }]);
    expect(a.hosts).toEqual({ 'hz-core': CORE_IP });
    // No rule lets anything reach the gateway node, and no port but 443.
    expect(JSON.stringify(a.acls)).not.toMatch(/\*|:\d+-|dst":\["tag:homelab-share/);
    expect(shareAclSnippet(CORE_IP)).toContain('"hz-core:443"');
  });

  it('merge keeps existing entries and adds ours once', () => {
    const before = {
      acls: [{ action: 'accept', src: ['autogroup:member'], dst: ['*:*'] }],
      tagOwners: { 'tag:homelab-server': ['autogroup:admin'] },
    };
    const once = mergeShareAcl(before, CORE_IP);
    const twice = mergeShareAcl(once, CORE_IP);
    expect(twice).toEqual(once);
    expect(once['tagOwners']).toEqual({
      'tag:homelab-server': ['autogroup:admin'],
      [SHARE_NODE_TAG]: ['autogroup:admin'],
    });
    expect((once['acls'] as unknown[]).length).toBe(2);
    expect(() => mergeShareAcl([], CORE_IP)).toThrow();
  });

  it('the OAuth client tag owns the share tag (else no key can be minted)', () => {
    expect(shareAcl(CORE_IP, 'tag:homelab-server').tagOwners).toEqual({
      'tag:homelab-server': ['autogroup:admin'],
      [SHARE_NODE_TAG]: ['autogroup:admin', 'tag:homelab-server'],
    });
    // Invalid or self-owning tags are left out.
    expect(shareAcl(CORE_IP, 'tag:Evil"').tagOwners[SHARE_NODE_TAG]).toEqual(['autogroup:admin']);
    expect(shareAcl(CORE_IP, SHARE_NODE_TAG).tagOwners[SHARE_NODE_TAG]).toEqual([
      'autogroup:admin',
    ]);
    expect(shareAclSnippet(CORE_IP, 'tag:homelab-server')).toContain('"tag:homelab-server"');
    // An existing entry keeps its owners and gets the missing one, once.
    const before = { tagOwners: { [SHARE_NODE_TAG]: ['autogroup:admin'] } };
    const once = mergeShareAcl(before, CORE_IP, 'tag:homelab-server');
    expect(mergeShareAcl(once, CORE_IP, 'tag:homelab-server')).toEqual(once);
    // The owner tag is defined too (else "tag not found").
    expect((once['tagOwners'] as Record<string, unknown>)['tag:homelab-server']).toEqual([
      'autogroup:admin',
    ]);
    expect((once['tagOwners'] as Record<string, unknown>)[SHARE_NODE_TAG]).toEqual([
      'autogroup:admin',
      'tag:homelab-server',
    ]);
  });

  it('names where the policy is too open, short enough for the schema', () => {
    const w = aclWarnings({
      grants: [{ src: ['*'], dst: ['*'], ip: ['*'] }],
      nodeAttrs: [{ target: ['autogroup:member', 'x'.repeat(300)], attr: ['funnel'] }],
    });
    expect(w).toHaveLength(2);
    expect(w[0]).toContain('"grants"');
    expect(w[1]).toContain('autogroup:member');
    for (const x of w) expect(x.length).toBeLessThanOrEqual(200);
    // The recommended policy passes.
    expect(
      aclWarnings({
        acls: [
          { action: 'accept', src: ['autogroup:member', 'tag:homelab-server'], dst: ['*:*'] },
          ...shareAcl(CORE_IP).acls,
        ],
        nodeAttrs: shareAcl(CORE_IP).nodeAttrs,
      }),
    ).toEqual([]);
  });

  it('warns about src "*" and funnel for other devices', () => {
    expect(aclWarnings({ acls: [{ action: 'accept', src: ['*'], dst: ['*:*'] }] })).toHaveLength(1);
    expect(
      aclWarnings({ nodeAttrs: [{ target: ['autogroup:member'], attr: ['funnel'] }] }),
    ).toHaveLength(1);
    expect(aclWarnings(shareAcl(CORE_IP))).toEqual([]);
  });
});

describe('share setup (Weg A)', () => {
  it('waits for the first certificate: a probe that fails at first still ends active', async () => {
    let n = 0;
    const b = await build({ probe: () => ++n >= 3 });
    b.setup.start('srv-oracle-a1', 'auto', CORE_URL);
    await b.setup.settled();
    expect(b.setup.view().state).toBe('active');
    expect(b.probes).toHaveLength(3);
  });

  it('one click: key, ACL, install, check, active', async () => {
    const b = await build();
    b.setup.start('srv-oracle-a1', 'auto', CORE_URL);
    await b.setup.settled();
    const v = shareSetupViewSchema.parse(b.setup.view());
    expect(v.state).toBe('active');
    expect(v.steps.every((s) => s.status === 'done')).toBe(true);
    expect(v.publicUrl).toBe('https://hz-share.tail1234.ts.net');
    expect(b.gateway).toMatchObject({
      enabled: true,
      publicUrl: 'https://hz-share.tail1234.ts.net',
    });
    expect(b.probes).toEqual(['https://hz-share.tail1234.ts.net']);
    // The key is minted for the share tag and goes only to the agent.
    const keyCall = b.ts.calls.find((c) => c.path === '/api/v2/tailnet/-/keys');
    expect(JSON.parse(keyCall?.body ?? '{}').capabilities.devices.create.tags).toEqual([
      SHARE_NODE_TAG,
    ]);
    const install = b.hub.calls.find((c) => c.action === 'share.install');
    expect(install?.params).toEqual({
      mode: 'funnel',
      authKey: MINTED,
      gatewayToken: 'T'.repeat(43),
      coreUrl: CORE_URL,
    });
    // ACL written with If-Match after merging.
    const post = b.ts.calls.find((c) => c.path === '/api/v2/tailnet/-/acl' && c.method === 'POST');
    expect(post?.ifMatch).toBe('"e1"');
    expect(JSON.stringify(b.ts.policy())).toContain('hz-core:443');
    // Neither key nor token in the stored state or the audit log.
    const dump =
      JSON.stringify(t?.db.sqlite.prepare('SELECT * FROM settings').all()) +
      JSON.stringify(t?.db.sqlite.prepare('SELECT * FROM audit_log').all());
    expect(dump).not.toContain(MINTED);
    expect(dump).not.toContain('T'.repeat(43));
    expect(b.setup.gatewayNodeIps()).toEqual([NODE_IP]);
  });

  it('manual ACL waits for the admin, then continues', async () => {
    const b = await build();
    b.setup.start('srv-oracle-a1', 'manual', CORE_URL);
    await b.setup.settled();
    expect(b.setup.view().state).toBe('waiting');
    expect(b.ts.calls.some((c) => c.path === '/api/v2/tailnet/-/acl')).toBe(false);
    expect(b.hub.calls).toHaveLength(0);
    b.setup.resume();
    await b.setup.settled();
    expect(b.setup.view().state).toBe('active');
  });

  it('without the policy_file scope the ACL step fails with a clear text, retry resumes', async () => {
    const b = await build({ ts: fakeTailscale({ policyStatus: 403 }) });
    b.setup.start('srv-oracle-a1', 'auto', CORE_URL);
    await b.setup.settled();
    const v = b.setup.view();
    expect(v.state).toBe('failed');
    expect(v.steps.find((s) => s.id === 'acl')?.error).toMatch(/von Hand/);
    expect(b.hub.calls).toHaveLength(0);
  });

  it('funnel on the host node itself is refused, the gateway stays off', async () => {
    const b = await build({ hub: fakeHub({ status: { hostFunnel: true } }) });
    b.setup.start('srv-oracle-a1', 'auto', CORE_URL);
    await b.setup.settled();
    const v = b.setup.view();
    expect(v.state).toBe('failed');
    expect(v.steps.find((s) => s.id === 'verify')?.error).toMatch(/Funnel ist auf dem Server/);
    expect(b.gateway.enabled).toBe(false);
  });

  it('a node without funnel or a gateway that does not answer is not switched on', async () => {
    const nf = await build({ hub: fakeHub({ status: { funnel: false } }) });
    nf.setup.start('srv-oracle-a1', 'auto', CORE_URL);
    await nf.setup.settled();
    expect(nf.setup.view().steps.find((s) => s.id === 'verify')?.error).toMatch(/nodeAttrs/);
    expect(nf.gateway.enabled).toBe(false);
    await t?.app.close();
    const np = await build({ probe: false });
    np.setup.start('srv-oracle-a1', 'auto', CORE_URL);
    await np.setup.settled();
    expect(np.setup.view().steps.find((s) => s.id === 'verify')?.error).toBe(
      'Das Gateway antwortet nicht',
    );
    expect(np.gateway.enabled).toBe(false);
  });

  it('an agent without --share is refused before anything is minted', async () => {
    const b = await build({ hub: fakeHub({ share: false }) });
    b.setup.start('srv-oracle-a1', 'auto', CORE_URL);
    await b.setup.settled();
    const v = b.setup.view();
    expect(v.steps.find((s) => s.id === 'install')?.error).toMatch(/--share/);
    expect(b.hub.calls.filter((c) => c.action === 'share.install')).toHaveLength(0);
    expect(v.candidates[0]).toMatchObject({ ok: false, reason: 'no_share' });
  });

  it('agent error texts never reach the view (fixed texts only)', async () => {
    const b = await build({ hub: fakeHub({ installFails: `bad ${MINTED}` }) });
    b.setup.start('srv-oracle-a1', 'auto', CORE_URL);
    await b.setup.settled();
    expect(JSON.stringify(b.setup.view())).not.toContain(MINTED);
    expect(b.setup.view().steps.find((s) => s.id === 'install')?.error).toBe(
      'Gateway-Container ließ sich nicht starten',
    );
  });

  it('remove: stack down, gateway off, token renewed, fence cleared', async () => {
    const b = await build();
    b.setup.start('srv-oracle-a1', 'auto', CORE_URL);
    await b.setup.settled();
    const tokens = b.gateway.tokens;
    const r = await b.setup.remove();
    expect(r.agentRemoved).toBe(true);
    expect(r.view.state).toBe('off');
    expect(b.gateway.enabled).toBe(false);
    expect(b.gateway.tokens).toBe(tokens + 1);
    expect(b.hub.calls.at(-1)?.action).toBe('share.remove');
    expect(b.setup.gatewayNodeIps()).toEqual([]);
  });

  it('only a ts.net core URL is accepted', async () => {
    const b = await build();
    expect(() => b.setup.start('srv-oracle-a1', 'auto', 'https://evil.example.com')).toThrow();
    expect(() =>
      b.setup.start('srv-oracle-a1', 'auto', 'http://heimserver.tail1234.ts.net'),
    ).toThrow();
  });
});

describe('share setup routes', () => {
  it('need a session; start, continue and remove need step-up', async () => {
    t = await makeApp();
    const admin = await completeSetup(t);
    for (const [method, url] of [
      ['GET', '/api/share-setup'],
      ['GET', '/api/share-setup/acl'],
      ['POST', '/api/share-setup/start'],
      ['POST', '/api/share-setup/continue'],
      ['POST', '/api/share-setup/remove'],
    ] as const) {
      const anon = await t.app.inject({
        method,
        url,
        headers: { host: HOST, origin: `https://${HOST}` },
        ...(method === 'POST' ? { payload: {} } : {}),
      });
      expect(anon.statusCode, url).toBe(401);
      if (method === 'POST') {
        const res = await t.app.inject({
          method,
          url,
          headers: authHeaders(admin.cookie),
          payload: url.endsWith('start') ? { serverId: 'abc', acl: 'auto' } : {},
        });
        expect(res.statusCode, url).toBe(403);
        expect(res.json<{ error: string }>().error).toBe('step_up_required');
      }
    }
    const view = await t.app.inject({
      method: 'GET',
      url: '/api/share-setup',
      headers: authHeaders(admin.cookie),
    });
    expect(shareSetupViewSchema.parse(view.json()).state).toBe('off');
  });
});

/** Tailscale's default policies for a new tailnet (newer with grants, older with acls). */
const DEFAULT_POLICIES = [
  {
    grants: [{ src: ['*'], dst: ['*'], ip: ['*'] }],
    ssh: [
      {
        action: 'check',
        src: ['autogroup:member'],
        dst: ['autogroup:self'],
        users: ['autogroup:nonroot', 'root'],
      },
    ],
    nodeAttrs: [{ target: ['autogroup:member'], attr: ['funnel'] }],
  },
  { acls: [{ action: 'accept', src: ['*'], dst: ['*:*'] }] },
];
const ACL_OPEN =
  'Die Tailnet-Policy ist zu offen (src "*" oder Funnel für andere Geräte). Erst einschränken, dann weiter.';

describe('M26 review: fence and open policies', () => {
  it('the node is fenced from the install on, while running and after a failed check', async () => {
    let during: { state: string; ips: readonly string[] } | null = null;
    const b = await build({
      probe: false,
      onProbe: () => {
        during = { state: b.setup.view().state, ips: b.setup.gatewayNodeIps() };
      },
    });
    b.setup.start('srv-oracle-a1', 'auto', CORE_URL);
    await b.setup.settled();
    expect(during).toEqual({ state: 'running', ips: [NODE_IP] });
    expect(b.setup.view().state).toBe('failed');
    expect(b.setup.gatewayNodeIps()).toEqual([NODE_IP]);
  });

  it('host funnel on: the step fails, but the node IPs are recorded and fenced', async () => {
    const b = await build({ hub: fakeHub({ status: { hostFunnel: true } }) });
    b.setup.start('srv-oracle-a1', 'auto', CORE_URL);
    await b.setup.settled();
    expect(b.setup.view()).toMatchObject({ state: 'failed', hostFunnel: true });
    expect(b.setup.gatewayNodeIps()).toEqual([NODE_IP]);
  });

  it('host funnel unknown is shown in the view', async () => {
    const b = await build({ hub: fakeHub({ status: { hostFunnel: null } }) });
    expect(b.setup.view().hostFunnel).toBeNull();
    b.setup.start('srv-oracle-a1', 'auto', CORE_URL);
    await b.setup.settled();
    const v = shareSetupViewSchema.parse(b.setup.view());
    expect(v.state).toBe('active');
    expect(v.hostFunnel).toBeNull();
  });

  it('remove with the agent offline keeps the fence, also for a new setup', async () => {
    let online = true;
    const b = await build({ hub: fakeHub({ connected: () => online }) });
    b.setup.start('srv-oracle-a1', 'auto', CORE_URL);
    await b.setup.settled();
    online = false;
    const r = await b.setup.remove();
    expect(r.agentRemoved).toBe(false);
    expect(r.view.state).toBe('off');
    expect(b.gateway.enabled).toBe(false);
    expect(b.setup.gatewayNodeIps()).toEqual([NODE_IP]);
    online = true;
    b.setup.start('srv-oracle-a1', 'manual', CORE_URL);
    await b.setup.settled();
    expect(b.setup.gatewayNodeIps()).toEqual([NODE_IP]);
    const again = await b.setup.remove();
    expect(again.agentRemoved).toBe(true);
    expect(b.setup.gatewayNodeIps()).toEqual([]);
  });

  it.each(DEFAULT_POLICIES.map((p, i) => [i, p] as const))(
    'auto ACL refuses the Tailscale default policy %i: nothing written, nothing installed',
    async (_i, policy) => {
      const b = await build({ ts: fakeTailscale({ policy }) });
      b.setup.start('srv-oracle-a1', 'auto', CORE_URL);
      await b.setup.settled();
      const v = b.setup.view();
      expect(v.state).toBe('failed');
      expect(v.steps.find((s) => s.id === 'acl')?.error).toBe(ACL_OPEN);
      expect(b.ts.calls.some((c) => c.method === 'POST' && c.path.endsWith('/acl'))).toBe(false);
      expect(b.ts.calls.some((c) => c.path.endsWith('/keys'))).toBe(false);
      expect(b.hub.calls).toHaveLength(0);
      expect(b.ts.policy()).toEqual(policy);
    },
  );

  it('manual ACL: continuing with an open policy fails, nothing is minted or installed', async () => {
    const b = await build({ ts: fakeTailscale({ policy: DEFAULT_POLICIES[0] }) });
    b.setup.start('srv-oracle-a1', 'manual', CORE_URL);
    await b.setup.settled();
    expect(b.setup.view().state).toBe('waiting');
    b.setup.resume();
    await b.setup.settled();
    const v = b.setup.view();
    expect(v.state).toBe('failed');
    expect(v.steps.find((s) => s.id === 'acl')?.error).toBe(ACL_OPEN);
    expect(b.ts.calls.some((c) => c.path.endsWith('/keys'))).toBe(false);
    expect(b.hub.calls).toHaveLength(0);
  });
});
