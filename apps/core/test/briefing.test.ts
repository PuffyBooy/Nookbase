import { afterEach, describe, expect, it } from 'vitest';
import {
  briefingResponseSchema,
  wallStateSchema,
  type BriefingResponse,
  type HaState,
} from '@hz/shared';
import {
  BriefingService,
  WALL_CACHE_MS,
  sinceLabel,
  wallWindowStart,
  type BriefingDeps,
} from '../src/briefing/service.js';
import { openDatabase, type DbHandle } from '../src/db/index.js';
import { WallService } from '../src/wall/service.js';
import { fromLocal } from '../src/calendar.js';
import {
  DAY,
  HOUR,
  briefingApp,
  getBriefing,
  seedEvents,
  type BriefingEnv,
} from './briefing-helpers.js';
import { authHeaders, T0, type TestApp } from './helpers.js';

let e: BriefingEnv | undefined;

afterEach(async () => {
  await e?.t.app.close();
  e = undefined;
});

function item(b: BriefingResponse, category: string) {
  return b.items.find((i) => i.category === category);
}

async function read(env: BriefingEnv, at: string) {
  return env.t.app.inject({
    method: 'POST',
    url: '/api/briefing/read',
    headers: authHeaders(env.cookie),
    payload: { at },
  });
}

describe('briefing (M35)', () => {
  it('first visit: last 24 h, nothing happened, collapsed', async () => {
    e = await briefingApp();
    const b = briefingResponseSchema.parse(await getBriefing(e));
    expect(b.sinceKind).toBe('default');
    expect(Date.parse(b.since)).toBe(e.t.clock.t - DAY);
    expect(b.unread).toBe(false);
    expect(b.items).toEqual([]);
    expect(b.summary).toMatch(/ist nichts passiert\./);
    expect(b.aiSummary).toBeNull();
    expect(b.skipped).toEqual(['devices', 'suggestions']);
  });

  it('collects every source into German lines with names, and the open todos', async () => {
    e = await briefingApp();
    seedEvents(e.t);
    const b = await getBriefing(e);
    expect(b.unread).toBe(true);
    expect(item(b, 'alerts')).toMatchObject({
      tone: 'crit',
      text: '1 neue Meldung (1 kritisch), 1 behoben',
      href: '/alerts',
    });
    expect(item(b, 'restarts')).toMatchObject({
      tone: 'warn',
      text: '2 Neustarts (1 automatisch), 1 fehlgeschlagen: nginx',
    });
    expect(item(b, 'selfheal')?.text).toBe('1 Selbstheilung: db');
    expect(item(b, 'updates')).toMatchObject({
      tone: 'ok',
      text: '1 Update eingespielt: heimserver',
    });
    expect(item(b, 'backups')).toMatchObject({
      tone: 'crit',
      text: '1 Backup fehlgeschlagen, 1 ok: welt',
    });
    expect(item(b, 'tasks')?.text).toBe('1 Aufgabe fehlgeschlagen, 0 ok: nachtbackup');
    expect(item(b, 'deploys')).toMatchObject({
      tone: 'crit',
      text: '1 Deploy, 1 fehlgeschlagen: my-app',
    });
    expect(item(b, 'games')?.text).toBe('1 Spieler in 1 Sitzung: welt');
    expect(item(b, 'checks')?.text).toBe('1 Website mit 1 Fehlschlag: example.at');
    expect(item(b, 'speedtest')?.text).toBe('1 Speedtest langsam (21,5 statt 100 Mbit/s)');

    const kinds = b.todos.map((t) => t.kind);
    expect(kinds).toEqual(
      expect.arrayContaining([
        'alerts_unacked',
        'updates_pending',
        'reboot_needed',
        'whitelist_requests',
        'checks_down',
      ]),
    );
    expect(b.todos.find((t) => t.kind === 'reboot_needed')?.text).toBe(
      'Neustart nötig: heimserver',
    );
    expect(b.todos.find((t) => t.kind === 'whitelist_requests')?.text).toBe(
      '1 Whitelist-Anfrage warten',
    );
    expect(b.summary).toContain('2 Neustarts (1 automatisch), 1 fehlgeschlagen');
    // The status sentence heads the page already; not repeated in the summary.
    expect(b.summary).not.toContain(b.status.sentence);
    expect(b.summary).toContain('Offen:');
    // Names stay out of the summary sentence (only in the rows).
    expect(b.summary).not.toContain('nginx');
    expect(b.status.alertsCrit).toBe(1);
    expect(b.status.tone).toBe('crit');
  });

  it('"Gelesen" collapses until something new happens', async () => {
    e = await briefingApp();
    seedEvents(e.t);
    const first = await getBriefing(e);
    expect(first.unread).toBe(true);
    e.t.clock.advance(5 * 60_000);
    const res = await read(e, first.generatedAt);
    expect(res.statusCode).toBe(200);
    const after = res.json<BriefingResponse>();
    expect(after.sinceKind).toBe('last_read');
    expect(after.since).toBe(first.generatedAt);
    expect(after.unread).toBe(false);
    expect(after.items).toEqual([]);
    // Todos still show what is waiting.
    expect(after.todos.length).toBeGreaterThan(0);

    e.t.clock.advance(10 * 60_000);
    seedEvents(e.t, e.t.clock.t - 60_000);
    const again = await getBriefing(e);
    expect(again.unread).toBe(true);
    expect(item(again, 'alerts')?.count).toBeGreaterThan(0);
  });

  it('a new visit after 2 h of silence starts where the last one ended', async () => {
    e = await briefingApp();
    const firstAt = e.t.clock.t;
    await getBriefing(e);
    e.t.clock.advance(10 * 60_000);
    const stillSame = await getBriefing(e);
    expect(stillSame.sinceKind).toBe('default');
    const lastSeen = e.t.clock.t;
    e.t.clock.advance(8 * HOUR);
    seedEvents(e.t, e.t.clock.t - HOUR);
    const b = await getBriefing(e);
    expect(b.sinceKind).toBe('last_visit');
    expect(Date.parse(b.since)).toBe(lastSeen);
    expect(Date.parse(b.since)).toBeGreaterThan(firstAt);
    expect(b.unread).toBe(true);
  });

  it('the window never reaches back more than 7 days', async () => {
    e = await briefingApp();
    await getBriefing(e);
    e.t.clock.advance(8 * DAY);
    const b = await getBriefing(e);
    expect(Date.parse(b.since)).toBe(e.t.clock.t - 7 * DAY);
  });

  it('switched-off modules leave their lines out', async () => {
    e = await briefingApp({
      speedtest: false,
      tasks: false,
      selfheal: false,
      games: false,
      github: false,
    });
    seedEvents(e.t);
    const b = await getBriefing(e);
    const cats = b.items.map((i) => i.category);
    for (const c of ['speedtest', 'tasks', 'selfheal', 'games', 'backups', 'deploys']) {
      expect(cats).not.toContain(c);
    }
    expect(b.todos.map((t) => t.kind)).not.toContain('whitelist_requests');
    expect(cats).toContain('alerts');
  });

  it('the wall gets a compact line since 22:00 without names', async () => {
    e = await briefingApp();
    seedEvents(e.t);
    const res = await e.t.app.inject({
      method: 'GET',
      url: '/api/wall/state',
      headers: authHeaders(e.cookie),
    });
    expect(res.statusCode).toBe(200);
    const wall = wallStateSchema.parse(res.json());
    expect(wall.briefing).toMatchObject({ label: 'Seit 22:00', tone: 'crit' });
    expect(wall.briefing?.sentence).toContain('2 Neustarts');
    expect(wall.briefing?.sentence).toContain('Backup fehlgeschlagen');
    for (const name of [
      'nginx',
      'welt',
      'heimserver',
      'example.at',
      'my-app',
      'nachtbackup',
      'db',
    ]) {
      expect(wall.briefing?.sentence).not.toContain(name);
    }
  });
});

describe('briefing helpers', () => {
  it('labels the window start in local time', () => {
    const now = fromLocal(2026, 11, 29, 7, 30);
    expect(sinceLabel(fromLocal(2026, 11, 29, 6, 5), now)).toBe('Seit 06:05');
    expect(sinceLabel(fromLocal(2026, 11, 28, 23, 10), now)).toBe('Seit gestern 23:10');
    expect(sinceLabel(fromLocal(2026, 11, 24, 23, 10), now)).toBe('Seit 24.11. 23:10');
  });

  it('the wall window starts at the last 22:00', () => {
    expect(wallWindowStart(fromLocal(2026, 11, 29, 7, 30))).toBe(fromLocal(2026, 11, 28, 22, 0));
    expect(wallWindowStart(fromLocal(2026, 11, 29, 23, 15))).toBe(fromLocal(2026, 11, 29, 22, 0));
    expect(wallWindowStart(fromLocal(2026, 12, 1, 3, 0))).toBe(fromLocal(2026, 11, 30, 22, 0));
    expect(T0).toBeGreaterThan(0);
  });
});

describe('briefing service units', () => {
  const svc = (db: DbHandle, now: () => number, extra: Partial<BriefingDeps> = {}) =>
    new BriefingService({
      db: db.db,
      now,
      modules: { enabled: () => true },
      servers: () => [],
      ...extra,
    });
  const asApp = (db: DbHandle) => ({ db }) as unknown as TestApp;

  it('the wall line is cached for a minute', () => {
    const db = openDatabase(':memory:');
    let now = T0;
    const s = svc(db, () => now);
    const first = s.wall();
    seedEvents(asApp(db), now - 1000);
    expect(s.wall()).toBe(first);
    now += WALL_CACHE_MS;
    expect(s.wall().sentence).toContain('Neustart');
    db.close();
  });

  it('a failing briefing never breaks the wall state', () => {
    const db = openDatabase(':memory:');
    const errors: unknown[] = [];
    const wall = new WallService({
      db: db.db,
      now: () => T0,
      sources: {
        modules: () => ({ games: false, homeassistant: false }),
        servers: () => [],
        games: () => [],
        // Read but unused with the module off.
        ha: () => ({}) as HaState,
        briefing: () => {
          throw new Error('boom');
        },
      },
      onError: (err) => errors.push(err),
    });
    const st = wall.state();
    expect(st.briefing).toBeNull();
    expect(st.sentence).toBe('Noch nichts verbunden.');
    expect(errors).toHaveLength(1);
    db.close();
  });

  it('suggestions stay skipped until a source is wired, then become a todo', () => {
    const db = openDatabase(':memory:');
    const plain = svc(db, () => T0).get(1);
    expect(plain.skipped).toContain('suggestions');
    expect(plain.todos.map((t) => t.kind)).not.toContain('suggestions_open');
    const wired = svc(db, () => T0, { suggestions: () => 2 }).get(1);
    expect(wired.skipped).not.toContain('suggestions');
    expect(wired.todos.find((t) => t.kind === 'suggestions_open')?.text).toBe('2 Vorschläge offen');
    db.close();
  });

  it('counts sessions and task runs that started before the window', () => {
    const db = openDatabase(':memory:');
    seedEvents(asApp(db), T0 - 10 * DAY);
    // Still open session that began 3 h before the 24-h window; a run started 2 h before.
    db.sqlite
      .prepare(
        `INSERT INTO game_player_sessions (game_id, player, started_at, last_seen) VALUES ('game-000001', 'alex', ?, ?)`,
      )
      .run(T0 - 27 * HOUR, T0);
    db.sqlite
      .prepare(
        `INSERT INTO task_runs (id, task_id, trigger, state, started_at, finished_at) VALUES ('tr-x', 'task-000001', 'manual', 'ok', ?, ?)`,
      )
      .run(T0 - 26 * HOUR, T0 - HOUR);
    const b = svc(db, () => T0).get(1);
    expect(b.items.find((i) => i.category === 'games')?.text).toBe('1 Spieler in 1 Sitzung: welt');
    expect(b.items.find((i) => i.category === 'tasks')?.text).toBe('1 Aufgabe gelaufen, alle ok');
    db.close();
  });
});
