import { afterEach, describe, expect, it } from 'vitest';
import { RpcError } from '../src/agents/hub.js';
import { writeSetting } from '../src/db/settings.js';
import { createSecretBox } from '../src/crypto.js';
import { TailscaleJoin } from '../src/servers/tailscale.js';
import { ShareSetupService } from '../src/share/setup.js';
import { authHeaders, completeSetup, HOST, KEY, makeApp, type TestApp } from './helpers.js';

/*
 * 2026-11-30 "Freunde-Zugang per Knopf": the admin switches the share capability of a
 * server from the Zentrale (step-up) instead of install-agent.sh --share on it.
 */

let t: TestApp | undefined;
afterEach(async () => {
  await t?.app.close();
  t = undefined;
});

function fakeHub(o: { connected?: boolean; fixed?: boolean; old?: boolean } = {}) {
  const calls: { action: string; params: unknown }[] = [];
  const updates: boolean[] = [];
  const share = false;
  return {
    calls,
    updates,
    // The agent no longer reconnects: the core takes its answer as the capability.
    setShareCapability: (_id: string, v: boolean) => {
      updates.push(v);
    },
    isConnected: () => o.connected ?? true,
    capabilities: () => ({ terminal: false, docker: true, share: updates.at(-1) ?? share }),
    call: async (_id: string, action: string, params: unknown) => {
      calls.push({ action, params });
      if (o.old) throw new RpcError('not_allowed', 'action not allowed');
      if (action !== 'share.allow') throw new Error(`unexpected ${action}`);
      if (o.fixed) return { share: true, fixed: true };
      const allow = (params as { allow: boolean }).allow;
      return { share: allow, fixed: false };
    },
  };
}

async function build(hub = fakeHub()) {
  t = await makeApp();
  const logged: { key: string; title: string }[] = [];
  const levels: string[] = [];
  const setup = new ShareSetupService({
    db: t.db.db,
    now: () => t?.clock.t ?? 0,
    log: t.app.log,
    tailscale: new TailscaleJoin({
      db: t.db.db,
      box: createSecretBox(Buffer.from(KEY, 'base64')),
      now: () => 0,
      base: 'https://api.tailscale.com',
      fetch: async () => new Response('{}', { status: 404 }),
    }),
    hub: hub as never,
    servers: () => [{ id: 'srv-oracle-a1', name: 'oracle-a1' }],
    shares: { newGatewayToken: () => 'T'.repeat(43), setGateway: () => undefined },
    alerts: {
      log: (key: string, level: string, title: string) => {
        logged.push({ key, title });
        levels.push(level);
        return {} as never;
      },
    },
  });
  return { setup, hub, logged, levels };
}

describe('share.allow from the Zentrale', () => {
  it('sends only share.allow with a boolean, audits and pushes', async () => {
    const { setup, hub, logged, levels } = await build();
    expect(await setup.allowServer('srv-oracle-a1', true)).toEqual({ share: true, fixed: false });
    expect(hub.calls).toEqual([{ action: 'share.allow', params: { allow: true } }]);
    expect(logged).toEqual([
      { key: 'share:capability:srv-oracle-a1', title: 'Freunde-Zugang auf oracle-a1 erlaubt' },
    ]);
    expect(setup.view().candidates[0]).toMatchObject({ ok: true, reason: null });
    expect(await setup.allowServer('srv-oracle-a1', false)).toEqual({ share: false, fixed: false });
    expect(logged.at(-1)?.title).toBe('Freunde-Zugang auf oracle-a1 entzogen');
    expect(levels).toEqual(['info', 'info']);
    expect(hub.updates).toEqual([true, false]);
  });

  it('unknown server 404, offline 409, old agent says so, fixed is not pushed', async () => {
    const a = await build();
    await expect(a.setup.allowServer('srv-nope', true)).rejects.toMatchObject({ status: 404 });
    await t?.app.close();
    const b = await build(fakeHub({ connected: false }));
    await expect(b.setup.allowServer('srv-oracle-a1', true)).rejects.toMatchObject({
      status: 409,
    });
    expect(b.hub.calls).toHaveLength(0);
    await t?.app.close();
    const c = await build(fakeHub({ old: true }));
    await expect(c.setup.allowServer('srv-oracle-a1', true)).rejects.toMatchObject({
      userMessage: 'Agent zu alt, bitte zuerst aktualisieren',
    });
    await t?.app.close();
    const d = await build(fakeHub({ fixed: true }));
    expect(await d.setup.allowServer('srv-oracle-a1', false)).toEqual({ share: true, fixed: true });
    expect(d.logged).toHaveLength(0);
  });

  it('switching off is refused while the gateway is on that server', async () => {
    const { setup, hub } = await build();
    // As after a setup (or a removal that could not reach the server).
    const stored = (setup as unknown as { stored(): Record<string, unknown> }).stored();
    if (!t) throw new Error('no app');
    writeSetting(t.db.db, 'share.setup', { ...stored, serverId: 'srv-oracle-a1' }, 0);
    await expect(setup.allowServer('srv-oracle-a1', false)).rejects.toMatchObject({
      status: 409,
    });
    expect(hub.calls).toHaveLength(0);
  });

  it('the route needs a session and step-up', async () => {
    t = await makeApp();
    const admin = await completeSetup(t);
    const payload = { serverId: 'srv-oracle-a1', allow: true };
    const anon = await t.app.inject({
      method: 'POST',
      url: '/api/share-setup/allow',
      headers: { host: HOST, origin: `https://${HOST}` },
      payload,
    });
    expect(anon.statusCode).toBe(401);
    const res = await t.app.inject({
      method: 'POST',
      url: '/api/share-setup/allow',
      headers: authHeaders(admin.cookie),
      payload,
    });
    expect(res.statusCode).toBe(403);
    expect(res.json<{ error: string }>().error).toBe('step_up_required');
  });
});
