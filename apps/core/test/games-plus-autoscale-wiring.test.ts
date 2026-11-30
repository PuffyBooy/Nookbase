import { afterEach, describe, expect, it } from 'vitest';
import { gameRelayResponseSchema, TRANSFER_CHUNK_BYTES } from '@hz/shared';
import { ANNOUNCE_NOW, ANNOUNCE_WAIT } from '../src/games/autoscale.js';
import { stepUp, type WsClient } from './agent-helpers.js';
import { rpcsOf } from './games-helpers.js';
import type { TestApp } from './helpers.js';
import { archive, installExport, withTwoServers } from './migrate-helpers.js';
import { addIngress, putIngress, putRelay, relayIdle } from './relay-helpers.js';

/**
 * M27: the production AutoscaleOps of setupGamePlus against the real M11
 * migration and the M15 relay (fake agents): announce goes out over RCON, the
 * backup runs, the target machine counts as up once its agent is connected, and
 * the move re-targets the relay while the friends' address stays the same.
 */

let t: TestApp | undefined;
const clients: WsClient[] = [];
afterEach(async () => {
  for (const c of clients.splice(0)) c.ws.terminate();
  await t?.app.close();
  t = undefined;
});

const TARGET_TS = '100.64.0.6';

describe('M27 autoscale wiring (plus-setup) with M11 migration and M15 relay', () => {
  it('announce, backup, ensureRunning and migrate: relay address unchanged', async () => {
    const m = await withTwoServers(
      clients,
      {},
      { targetListening: [], targetTailscaleIp: TARGET_TS },
    );
    const s = m.s;
    t = s.t;
    const core = s.t.app.hzCore;
    const ing = await addIngress(s, clients);
    await stepUp(s.t, s.secret, s.cookie);
    expect((await putIngress(s, ing.serverId)).statusCode).toBe(200);
    const relayRes = await putRelay(s, m.gameId, { ingressServerId: ing.serverId });
    expect(relayRes.statusCode, relayRes.body).toBe(200);
    await relayIdle(s);
    const address = gameRelayResponseSchema.parse(relayRes.json()).relay?.address;
    expect(address).toBeTruthy();
    expect(core.games.summary(m.gameId)?.address).toBe(address);

    const ops = core.gamePlus.autoscaleOps;
    expect(ops.exists(m.gameId)).toBe(true);
    expect(ops.serverOf(m.gameId)).not.toBe(m.target.serverId);

    // Announcement: fixed `say` of the template over RCON, ASCII only.
    const rcons = rpcsOf(s, 'game.rcon').length;
    await ops.announce(m.gameId, ANNOUNCE_WAIT);
    await ops.announce(m.gameId, ANNOUNCE_NOW);
    const said = rpcsOf(s, 'game.rcon')
      .slice(rcons)
      .map((r) => (r.params as { command: string }).command);
    expect(said).toHaveLength(2);
    for (const c of said) {
      expect(c).toMatch(/^say [A-Za-z -]+$/);
      expect(c).toContain('Adresse bleibt gleich');
    }

    // Backup through the game service.
    const backups = rpcsOf(s, 'game.backup').length;
    expect(await ops.backup(m.gameId)).toBe(true);
    expect(rpcsOf(s, 'game.backup')).toHaveLength(backups + 1);

    // The cloud start is the M22 service; once it says yes, the connected agent counts.
    const cloud = core.cloud;
    const started: string[] = [];
    cloud.ensureRunning = async (serverId: string) => {
      started.push(serverId);
      return true;
    };
    expect(await ops.ensureRunning(m.target.serverId)).toBe(true);
    expect(started).toEqual([m.target.serverId]);

    // The move is the M11 migration; the relay points at the new host, same address.
    installExport(s, { data: archive(TRANSFER_CHUNK_BYTES + 10) });
    expect(await ops.migrate(m.gameId, m.target.serverId)).toBe(true);
    await relayIdle(s);
    expect(ops.serverOf(m.gameId)).toBe(m.target.serverId);
    expect(ing.sets.at(-1)?.[0]?.target.host).toBe(TARGET_TS);
    const after = core.games.summary(m.gameId);
    expect(after?.address).toBe(address);
    expect(after?.relay?.state).toBe('ok');
  });

  it('migrate to an unknown server fails without moving anything', async () => {
    const m = await withTwoServers(clients);
    t = m.s.t;
    const ops = m.s.t.app.hzCore.gamePlus.autoscaleOps;
    const before = ops.serverOf(m.gameId);
    await expect(ops.migrate(m.gameId, 'no-such-server')).rejects.toBeTruthy();
    expect(ops.serverOf(m.gameId)).toBe(before);
  });
});
