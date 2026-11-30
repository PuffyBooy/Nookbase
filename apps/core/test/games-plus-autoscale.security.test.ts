import { afterEach, describe, expect, it } from 'vitest';
import { decideAutoscale, type AutoscaleRule } from '@hz/shared';
import {
  ANNOUNCE_NOW,
  ANNOUNCE_WAIT,
  AutoscaleService,
  type AutoscaleOps,
} from '../src/games/autoscale.js';
import { stepUp, type WsClient } from './agent-helpers.js';
import { gameRequest, readyGame, REPO_TEMPLATES, withGames } from './games-helpers.js';
import { makeApp, type TestApp } from './helpers.js';

let t: TestApp | undefined;
const clients: WsClient[] = [];
afterEach(async () => {
  for (const c of clients.splice(0)) c.ws.terminate();
  await t?.app.close();
  t = undefined;
});

const MIN = 60_000;
const RULE: AutoscaleRule = {
  enabled: true,
  upPlayers: 5,
  upTpsBelow: 15,
  upMinutes: 5,
  downPlayersBelow: 2,
  downMinutes: 30,
  bigServerId: 'azure-big',
  smallServerId: 'home',
  moveWhen: 'empty',
  moveTime: null,
  announce: true,
};

describe('M27 autoscale: decision rules', () => {
  const base = {
    rule: RULE,
    position: 'small' as const,
    pending: null,
    since: null,
    overBudget: false,
    pricesConfirmed: true,
    clock: '12:00',
  };

  it('the condition must hold for the whole time, then waits for an empty server', () => {
    let d = decideAutoscale({ ...base, sample: { at: 0, players: 6, tps: 20 } });
    expect(d).toMatchObject({ pending: 'up', since: 0, move: null });
    d = decideAutoscale({ ...base, ...d, sample: { at: 4 * MIN, players: 6, tps: 20 } });
    expect(d.move).toBeNull();
    d = decideAutoscale({ ...base, ...d, sample: { at: 5 * MIN, players: 6, tps: 20 } });
    expect(d).toMatchObject({ move: null, blocked: 'players_online' });
    d = decideAutoscale({ ...base, ...d, sample: { at: 6 * MIN, players: 0, tps: 20 } });
    expect(d).toMatchObject({ move: 'up', blocked: null });
  });

  it('a gap before the time is up resets the timer; TPS alone also triggers', () => {
    let d = decideAutoscale({ ...base, sample: { at: 0, players: 6, tps: 20 } });
    d = decideAutoscale({ ...base, ...d, sample: { at: 2 * MIN, players: 3, tps: 20 } });
    expect(d).toMatchObject({ pending: null, since: null });
    d = decideAutoscale({ ...base, sample: { at: 0, players: 1, tps: 9 } });
    expect(d.pending).toBe('up');
  });

  it('never with players online, except at the rule time', () => {
    const due = { pending: 'up' as const, since: 0 };
    expect(
      decideAutoscale({ ...base, ...due, sample: { at: 10 * MIN, players: 7, tps: 20 } }).move,
    ).toBeNull();
    const timed = { ...RULE, moveWhen: 'time' as const, moveTime: '04:00' };
    expect(
      decideAutoscale({
        ...base,
        ...due,
        rule: timed,
        clock: '04:00',
        sample: { at: 10 * MIN, players: 7, tps: 20 },
      }).move,
    ).toBe('up');
    expect(
      decideAutoscale({
        ...base,
        ...due,
        rule: timed,
        clock: '04:01',
        sample: { at: 10 * MIN, players: 7, tps: 20 },
      }).blocked,
    ).toBe('players_online');
  });

  it('never over budget and never without confirmed prices', () => {
    const due = { pending: 'up' as const, since: 0, sample: { at: 10 * MIN, players: 0, tps: 20 } };
    expect(decideAutoscale({ ...base, ...due, overBudget: true })).toMatchObject({
      move: null,
      blocked: 'over_budget',
    });
    expect(decideAutoscale({ ...base, ...due, pricesConfirmed: false })).toMatchObject({
      move: null,
      blocked: 'no_prices',
    });
  });

  it('an unknown player count (query failed) is never 0: no timer, no move', () => {
    const due = { pending: 'down' as const, since: 0 };
    for (const position of ['small', 'big'] as const) {
      for (const rule of [RULE, { ...RULE, moveWhen: 'time' as const, moveTime: '12:00' }]) {
        expect(
          decideAutoscale({
            ...base,
            ...due,
            rule,
            position,
            sample: { at: 60 * MIN, players: null, tps: 5 },
          }),
        ).toEqual({ pending: null, since: null, move: null, blocked: 'players_unknown' });
      }
    }
  });

  it('back down after 30 minutes below the limit; off or elsewhere does nothing', () => {
    let d = decideAutoscale({ ...base, position: 'big', sample: { at: 0, players: 1, tps: 20 } });
    expect(d.pending).toBe('down');
    d = decideAutoscale({
      ...base,
      position: 'big',
      ...d,
      sample: { at: 30 * MIN, players: 0, tps: 20 },
    });
    expect(d.move).toBe('down');
    expect(
      decideAutoscale({
        ...base,
        rule: { ...RULE, enabled: false },
        sample: { at: 0, players: 50, tps: 1 },
      }),
    ).toMatchObject({ pending: null, move: null });
    expect(
      decideAutoscale({ ...base, position: 'other', sample: { at: 0, players: 50, tps: 1 } })
        .pending,
    ).toBeNull();
  });
});

/** A simulated home server, a bigger Azure dummy and a relay in front of both. */
function sim() {
  const st = {
    server: 'home',
    players: 0 as number | null,
    tps: 20 as number | null,
    overBudget: false,
    live: true,
    relay: 'play.example.org:25565',
    azureRunning: false,
    clock: '12:00',
    calls: [] as string[],
    announcements: [] as string[],
  };
  const ops: AutoscaleOps = {
    exists: () => true,
    serverOf: () => st.server,
    sample: () => ({ players: st.players, tps: st.tps }),
    busy: () => false,
    isCloud: (id) => id === 'azure-big',
    overBudget: () => st.overBudget,
    pricesConfirmed: () => st.live,
    clock: () => st.clock,
    announce: async (_id, text) => {
      st.announcements.push(text);
    },
    backup: async () => {
      st.calls.push('backup');
      return true;
    },
    ensureRunning: async (id) => {
      st.calls.push(`start ${id}`);
      st.azureRunning = true;
      return true;
    },
    migrate: async (_id, target) => {
      // The M11 migration moves the world (sha256 checked) and points the
      // relay at the new server; the address friends use stays.
      if (target === 'azure-big' && !st.azureRunning) return false;
      st.calls.push(`migrate ${target}`);
      st.server = target;
      return true;
    },
  };
  return { st, ops };
}

describe('M27 autoscale: simulation', () => {
  async function service() {
    t = await makeApp();
    const s = sim();
    const svc = new AutoscaleService({ db: t.db.db, now: () => t?.clock.t ?? 0, ops: s.ops });
    svc.setRule('game0001', RULE);
    const step = async (ms: number): Promise<void> => {
      t?.clock.advance(ms);
      await svc.tick();
      await svc.idle();
    };
    return { ...s, svc, step };
  }

  it('acceptance: 6 players, then empty: moves to the bigger Azure dummy, relay address unchanged', async () => {
    const { st, svc, step } = await service();
    st.players = 6;
    await step(MIN);
    for (let i = 0; i < 5; i++) await step(MIN);
    // Due, but people play: announced once, no move.
    expect(st.server).toBe('home');
    expect(svc.state('game0001')).toMatchObject({ pending: 'up', blocked: 'players_online' });
    expect(st.announcements).toEqual([ANNOUNCE_WAIT]);
    await step(MIN);
    expect(st.announcements).toEqual([ANNOUNCE_WAIT]);
    st.players = 0;
    await step(MIN);
    expect(st.calls).toEqual(['backup', 'start azure-big', 'migrate azure-big']);
    expect(st.server).toBe('azure-big');
    expect(st.relay).toBe('play.example.org:25565');
    expect(svc.state('game0001')).toMatchObject({
      position: 'big',
      pending: null,
      lastText: 'Auf den großen Server umgezogen.',
    });
    // Empty for 30 minutes: back home.
    for (let i = 0; i < 31; i++) await step(MIN);
    expect(st.server).toBe('home');
    expect(st.calls.at(-1)).toBe('migrate home');
  });

  it('player query fails on the big server: it stays, status warns with text', async () => {
    const { st, step, svc } = await service();
    st.server = 'azure-big';
    st.azureRunning = true;
    st.players = null;
    for (let i = 0; i < 40; i++) await step(MIN);
    expect(st.calls).toEqual([]);
    expect(st.server).toBe('azure-big');
    expect(svc.state('game0001')).toMatchObject({
      position: 'big',
      pending: null,
      blocked: 'players_unknown',
      status: 'warn',
    });
    expect(svc.state('game0001').text).toContain('Spielerzahl unbekannt');
    // Known again and empty: the 30 minutes start from now, not from before.
    st.players = 0;
    for (let i = 0; i < 29; i++) await step(MIN);
    expect(st.server).toBe('azure-big');
    for (let i = 0; i < 2; i++) await step(MIN);
    expect(st.server).toBe('home');
  });

  it('over budget or without live prices nothing moves', async () => {
    const { st, step, svc } = await service();
    st.players = 9;
    st.overBudget = true;
    for (let i = 0; i < 7; i++) await step(MIN);
    st.players = 0;
    await step(MIN);
    expect(st.calls).toEqual([]);
    expect(svc.state('game0001').blocked).toBe('over_budget');
    st.overBudget = false;
    st.live = false;
    await step(MIN);
    expect(st.calls).toEqual([]);
    expect(svc.state('game0001').blocked).toBe('no_prices');
  });

  it('time rule: moves with players online at the set time, announced first', async () => {
    const { st, step, svc } = await service();
    svc.setRule('game0001', { ...RULE, moveWhen: 'time', moveTime: '04:00' });
    st.players = 8;
    for (let i = 0; i < 7; i++) await step(MIN);
    expect(st.calls).toEqual([]);
    st.clock = '04:00';
    await step(MIN);
    expect(st.announcements.at(-1)).toBe(ANNOUNCE_NOW);
    expect(st.server).toBe('azure-big');
  });
});

describe('M27 autoscale: routes', () => {
  it('needs module cloud, step-up and an Azure machine as the big server', async () => {
    const s = await withGames(clients, { templatesDir: REPO_TEMPLATES });
    t = s.t;
    const g = await readyGame(s);
    const get = await gameRequest(s, 'GET', `/api/games/${g.id}/autoscale`);
    expect(get.statusCode).toBe(200);
    expect(get.json()).toMatchObject({ rule: null, machines: [] });
    const body = { rule: { ...RULE, bigServerId: s.serverId, smallServerId: 'other-server' } };
    let res = await gameRequest(s, 'PUT', `/api/games/${g.id}/autoscale`, body);
    expect(res.statusCode).toBe(403);
    await stepUp(s.t, s.secret, s.cookie);
    res = await gameRequest(s, 'PUT', `/api/games/${g.id}/autoscale`, body);
    // Module cloud is off in this setup.
    expect(res.statusCode).toBe(409);
    expect(res.body).toContain('Modul Cloud');
    res = await gameRequest(s, 'PUT', `/api/games/${g.id}/autoscale`, {
      rule: { ...RULE, upPlayers: null, upTpsBelow: null },
    });
    expect(res.statusCode).toBe(409);
  });
});
