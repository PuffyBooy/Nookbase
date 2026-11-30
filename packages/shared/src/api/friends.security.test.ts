import { describe, expect, it } from 'vitest';
import { rpcParamsByAction } from '../agent-protocol.js';
import { shareCoreUrlSchema } from '../agent-share.js';
import {
  friendCreateRequestSchema,
  friendGameKeySchema,
  friendMinecraftRequestSchema,
  friendOverviewResponseSchema,
  friendUpdateRequestSchema,
} from './friends.js';
import { shareSetupStartRequestSchema, shareSetupViewSchema } from './share-setup.js';

const game = {
  name: 'survival',
  game: 'Minecraft Java',
  version: null,
  status: 'ok',
  statusText: 'Läuft',
  address: null,
  players: null,
  whitelist: true,
  sleeping: false,
};

describe('M26 friends schemas', () => {
  it('create: strict, no admin or create right, each game once, at most 20', () => {
    const base = {
      name: 'Max',
      expires: '30d',
      grants: [{ gameId: 'abcdefgh1234', perms: ['power'] }],
    };
    expect(friendCreateRequestSchema.safeParse(base).success).toBe(true);
    for (const bad of [
      { ...base, admin: true },
      { ...base, grants: [{ gameId: 'abcdefgh1234', perms: ['create'] }] },
      { ...base, grants: [{ gameId: 'abcdefgh1234', perms: ['power'], serverId: 'x' }] },
      { ...base, grants: [base.grants[0], base.grants[0]] },
      {
        ...base,
        grants: Array.from({ length: 21 }, (_, i) => ({
          gameId: `game${String(i).padStart(8, '0')}`,
          perms: ['power'],
        })),
      },
      { ...base, discordId: '123' },
      { ...base, pin: '12345' },
    ]) {
      expect(friendCreateRequestSchema.safeParse(bad).success).toBe(false);
    }
    expect(friendUpdateRequestSchema.safeParse({ grants: base.grants }).success).toBe(false);
  });

  it('Minecraft name only [A-Za-z0-9_]{3,16}', () => {
    for (const ok of ['Max', 'Max_123', 'a'.repeat(16)]) {
      expect(friendMinecraftRequestSchema.safeParse({ player: ok }).success).toBe(true);
    }
    for (const bad of ['ab', 'a'.repeat(17), 'Max Muster', 'max;op', 'Mäx', '']) {
      expect(friendMinecraftRequestSchema.safeParse({ player: bad }).success).toBe(false);
    }
  });

  it('game keys are plain ids, never paths', () => {
    expect(friendGameKeySchema.safeParse('../../x').success).toBe(false);
    expect(friendGameKeySchema.safeParse('abc').success).toBe(false);
    expect(friendGameKeySchema.safeParse('Grant_key-0001').success).toBe(true);
  });

  it('overview is strict: no server, game id or address fields can slip through', () => {
    const ov = {
      person: 'Max',
      expiresAt: null,
      minecraftName: null,
      games: [{ key: 'Grant_key-0001', perms: ['power'], game, whitelist: 'none', own: false }],
    };
    expect(friendOverviewResponseSchema.safeParse(ov).success).toBe(true);
    expect(friendOverviewResponseSchema.safeParse({ ...ov, friends: [] }).success).toBe(false);
    expect(
      friendOverviewResponseSchema.safeParse({
        ...ov,
        games: [{ ...ov.games[0], serverId: 'srv' }],
      }).success,
    ).toBe(false);
    expect(
      friendOverviewResponseSchema.safeParse({
        ...ov,
        games: [{ ...ov.games[0], game: { ...game, tailnetIp: '100.64.0.1' } }],
      }).success,
    ).toBe(false);
  });
});

describe('M26 share setup and agent share schemas', () => {
  it('core URL of the gateway: only https://<name>.ts.net', () => {
    expect(shareCoreUrlSchema.safeParse('https://heimserver.tail1234.ts.net').success).toBe(true);
    for (const bad of [
      'http://heimserver.tail1234.ts.net',
      'https://heimserver.tail1234.ts.net/',
      'https://heimserver.tail1234.ts.net.evil.com',
      'https://evil.com/.ts.net',
      'https://user@heimserver.tail1234.ts.net',
    ]) {
      expect(shareCoreUrlSchema.safeParse(bad).success, bad).toBe(false);
    }
  });

  it('the agent allowlist has exactly the four share actions, all strict', () => {
    const share = Object.keys(rpcParamsByAction).filter((a) => a.startsWith('share.'));
    expect(share.sort()).toEqual(['share.allow', 'share.install', 'share.remove', 'share.status']);
    expect(rpcParamsByAction['share.status'].safeParse({ command: 'id' }).success).toBe(false);
    // share.allow takes a boolean and nothing else (no other capability rides along).
    expect(rpcParamsByAction['share.allow'].safeParse({ allow: true, tasks: true }).success).toBe(
      false,
    );
  });

  it('setup start takes only a server id and the ACL mode', () => {
    expect(shareSetupStartRequestSchema.safeParse({ serverId: 'srv1', acl: 'auto' }).success).toBe(
      true,
    );
    expect(
      shareSetupStartRequestSchema.safeParse({ serverId: 'srv1', acl: 'auto', authKey: 'x' })
        .success,
    ).toBe(false);
    expect(shareSetupStartRequestSchema.safeParse({ serverId: '../x', acl: 'auto' }).success).toBe(
      false,
    );
  });

  it('the setup view shows only fixed error texts', () => {
    const v = {
      mode: 'funnel',
      state: 'failed',
      serverId: null,
      serverName: null,
      publicUrl: null,
      steps: [{ id: 'install', status: 'failed', error: 'compose up failed: TS_AUTHKEY=x' }],
      acl: null,
      oauth: true,
      hostFunnel: null,
      candidates: [],
      updatedAt: null,
    };
    expect(shareSetupViewSchema.safeParse(v).success).toBe(false);
  });
});
