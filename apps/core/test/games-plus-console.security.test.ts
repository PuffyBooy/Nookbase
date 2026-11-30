import { afterEach, describe, expect, it } from 'vitest';
import {
  FRIEND_CONSOLE_BLOCKS,
  parseFriendCommand,
  shareConsoleBlocksResponseSchema,
  shareConsoleConfigResponseSchema,
  shareConsoleResponseSchema,
} from '@hz/shared';
import { chatLine, maskIps } from '../src/share/console-blocks.js';
import { stepUp, type WsClient } from './agent-helpers.js';
import { gameRequest, readyGame, REPO_TEMPLATES, rpcsOf, withGames } from './games-helpers.js';
import type { TestApp } from './helpers.js';
import { createShare, friend } from './share-helpers.js';

let t: TestApp | undefined;
const clients: WsClient[] = [];
afterEach(async () => {
  for (const c of clients.splice(0)) c.ws.terminate();
  await t?.app.close();
  t = undefined;
});

const MC = FRIEND_CONSOLE_BLOCKS['minecraft-java'] ?? [];

describe('M27 friend console: parser (no free text to RCON)', () => {
  it('accepts building blocks and rebuilds the command', () => {
    expect(parseFriendCommand('time set day', MC)).toMatchObject({
      ok: true,
      command: 'time set day',
    });
    expect(parseFriendCommand('/TIME SET Night', MC)).toMatchObject({ command: 'time set night' });
    expect(parseFriendCommand('weather clear', MC)).toMatchObject({ command: 'weather clear' });
    expect(parseFriendCommand('tp Steve Alex_2', MC)).toMatchObject({ command: 'tp Steve Alex_2' });
  });

  it.each([
    ['op Steve'],
    ['deop Steve'],
    ['stop'],
    ['whitelist off'],
    ['time set day; op Steve'],
    ['time set day\nop Steve'],
    ['time set day\rop Steve'],
    ['time set day\u0000'],
    ['time set day op Steve'],
    ['time  set day'],
    ['time set 1000'],
    ['time set day extra'],
    ['weather clear | op'],
    ['tp @a Steve'],
    ['tp Steve ~ ~ ~'],
    ['tp Steve $(whoami)'],
    ['tp "Steve" Alex'],
    ['tp St Alex'],
    ['execute as @a run op @s'],
    ['x'.repeat(101)],
    [''],
  ])('refuses %j', (line) => {
    expect(parseFriendCommand(line, MC).ok).toBe(false);
  });

  it('only the blocks of the link count', () => {
    const onlyTime = MC.filter((b) => b.id === 'time');
    expect(parseFriendCommand('weather rain', onlyTime).ok).toBe(false);
  });

  it('chat filter keeps chat and join lines, drops everything else', () => {
    expect(chatLine('[12:00:01] [Server thread/INFO]: <Steve> hallo')).toBe('<Steve> hallo');
    expect(chatLine('[12:00:01] [Server thread/INFO]: [Not Secure] <Mia> hi')).toBe('<Mia> hi');
    expect(chatLine('[12:00:01] [Server thread/INFO]: Steve joined the game')).toBe(
      'Steve joined the game',
    );
    for (const l of [
      '[12:00:01] [Server thread/INFO]: Steve[/203.0.113.7:51234] logged in with entity id 1',
      '[12:00:01] [Server thread/INFO]: [Rcon: Made Steve a server operator]',
      '[12:00:01] [RCON Listener #1/INFO]: Thread RCON Client /127.0.0.1 started',
      "[12:00:01] [Server thread/WARN]: Can't keep up!",
      'Opped Steve',
    ]) {
      expect(chatLine(l), l).toBeNull();
    }
  });

  it('chat lines never show IPv4 or IPv6 addresses', () => {
    const line = (t: string) => chatLine(`[12:00:01] [Server thread/INFO]: <Steve> ${t}`);
    expect(line('komm auf 203.0.113.7:25565')).toBe('<Steve> komm auf [IP]:25565');
    expect(line('v6 2001:db8::1 oder fe80:0:0:0:1:2:3:4')).toBe('<Steve> v6 [IP] oder [IP]');
    expect(line('::1')).toBe('<Steve> [IP]');
    expect(line('treffen um 12:30, Haus 10.5')).toBe('<Steve> treffen um 12:30, Haus 10.5');
    expect(maskIps('a'.repeat(5000) + ':'.repeat(5000))).toContain('[IP]');
  });
});

describe('M27 friend console over the share API', () => {
  async function setup(perms: string[] = ['console']) {
    const s = await withGames(clients, { templatesDir: REPO_TEMPLATES });
    t = s.t;
    const g = await readyGame(s);
    const share = await createShare(s, g.id, { perms });
    return { s, g, share };
  }

  it('acceptance: a friend with `console` may run `time set day`, `op` is refused', async () => {
    const { s, g, share } = await setup();
    const blocks = await friend(s, 'GET', 'console/blocks', { token: share.token });
    expect(blocks.statusCode).toBe(200);
    expect(shareConsoleBlocksResponseSchema.parse(blocks.json()).blocks.map((b) => b.id)).toEqual([
      'time',
      'weather',
      'list',
    ]);
    const ok = await friend(s, 'POST', 'console', {
      token: share.token,
      payload: { command: 'time set day' },
    });
    expect(ok.statusCode, ok.body).toBe(200);
    expect(rpcsOf(s, 'game.rcon').map((r) => (r.params as { command: string }).command)).toContain(
      'time set day',
    );
    const before = rpcsOf(s, 'game.rcon').length;
    for (const command of ['op Steve', 'time set day; op Steve', 'tp Steve Alex']) {
      const res = await friend(s, 'POST', 'console', { token: share.token, payload: { command } });
      expect(res.statusCode, command).toBe(403);
    }
    expect(rpcsOf(s, 'game.rcon').length).toBe(before);
    // Audit: the accepted command and the refusals, never the refused text.
    const audit = await gameRequest(s, 'GET', `/api/games/${g.id}/share-audit`);
    const entries = audit.json<{ entries: { action: string; detail: string | null }[] }>().entries;
    expect(entries.filter((e) => e.action === 'console_command').map((e) => e.detail)).toEqual([
      'time set day',
    ]);
    expect(entries.filter((e) => e.action === 'denied').length).toBe(3);
    expect(JSON.stringify(entries)).not.toContain('op Steve');
  });

  it('rate limit per friend: 6 commands per minute', async () => {
    const { s, share } = await setup();
    const codes: number[] = [];
    for (let i = 0; i < 8; i++) {
      const res = await friend(s, 'POST', 'console', {
        token: share.token,
        payload: { command: 'weather clear' },
      });
      codes.push(res.statusCode);
    }
    expect(codes.filter((c) => c === 200).length).toBeLessThanOrEqual(6);
    expect(codes).toContain(429);
  });

  it('the friend never sees admin commands or other output', async () => {
    const { s, g, share } = await setup();
    await stepUp(s.t, s.secret, s.cookie);
    const admin = await gameRequest(s, 'POST', `/api/games/${g.id}/rcon`, { command: 'op Steve' });
    expect(admin.statusCode, admin.body).toBe(200);
    const res = await friend(s, 'GET', 'console', { token: share.token });
    expect(res.statusCode).toBe(200);
    const lines = shareConsoleResponseSchema.parse(res.json()).lines;
    expect(JSON.stringify(lines)).not.toContain('op Steve');
  });

  it('a link without `console` gets no blocks and no commands', async () => {
    const { s, share } = await setup(['power']);
    await stepUp(s.t, s.secret, s.cookie);
    const put = await gameRequest(s, 'PUT', `/api/shares/${share.id}/console`, {
      blocks: ['time'],
    });
    expect(put.statusCode).toBe(409);
    expect((await friend(s, 'GET', 'console/blocks', { token: share.token })).statusCode).toBe(403);
    const res = await friend(s, 'POST', 'console', {
      token: share.token,
      payload: { command: 'time set day' },
    });
    expect(res.statusCode).toBe(403);
  });

  it('admin picks the blocks per link (step-up); unknown blocks are refused', async () => {
    const { s, share } = await setup();
    const view = await gameRequest(s, 'GET', `/api/shares/${share.id}/console`);
    expect(shareConsoleConfigResponseSchema.parse(view.json()).available.map((b) => b.id)).toEqual([
      'time',
      'weather',
      'tp',
      'list',
    ]);
    // createShare did a step-up a moment ago; let it run out.
    s.t.clock.advance(20 * 60_000);
    await s.keepAlive();
    let res = await gameRequest(s, 'PUT', `/api/shares/${share.id}/console`, { blocks: ['tp'] });
    expect(res.statusCode).toBe(403);
    await stepUp(s.t, s.secret, s.cookie);
    res = await gameRequest(s, 'PUT', `/api/shares/${share.id}/console`, { blocks: ['op'] });
    expect(res.statusCode).toBe(400);
    res = await gameRequest(s, 'PUT', `/api/shares/${share.id}/console`, { blocks: ['tp'] });
    expect(res.statusCode).toBe(200);
    const tp = await friend(s, 'POST', 'console', {
      token: share.token,
      payload: { command: 'tp Steve Alex' },
    });
    expect(tp.statusCode, tp.body).toBe(200);
    const time = await friend(s, 'POST', 'console', {
      token: share.token,
      payload: { command: 'time set day' },
    });
    expect(time.statusCode).toBe(403);
  });
});
