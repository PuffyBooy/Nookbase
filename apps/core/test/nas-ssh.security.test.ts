import type { AddressInfo } from 'node:net';
import ssh2 from 'ssh2';
import { afterEach, describe, expect, it } from 'vitest';
import {
  SshFailure,
  createSshClient,
  generateSshKey,
  hostKeyFingerprint,
  parseMdstat,
  parseSmart,
} from '../src/storage/nas-ssh.js';

/**
 * The real ssh2 client against an in-process ssh2 server on 127.0.0.1 (a fake
 * NAS, no real SSH host): host key pinning, public key auth, exec limits.
 */

interface FakeNas {
  port: number;
  fingerprint: string;
  auths: string[];
  commands: string[];
  close(): Promise<void>;
}

const servers: FakeNas[] = [];
afterEach(async () => {
  for (const s of servers.splice(0)) await s.close();
});

async function fakeNas(clientPublicKey: string, reply: (cmd: string) => string): Promise<FakeNas> {
  const hostPair = generateSshKey();
  const host = { private: hostPair.privateKey, public: hostPair.publicKey };
  const parsedHost = ssh2.utils.parseKey(host.private);
  if (parsedHost instanceof Error) throw parsedHost;
  const allowed = ssh2.utils.parseKey(clientPublicKey);
  if (allowed instanceof Error) throw allowed;
  const auths: string[] = [];
  const commands: string[] = [];
  const server = new ssh2.Server({ hostKeys: [host.private] }, (client) => {
    client.on('error', () => undefined);
    client.on('authentication', (ctx) => {
      auths.push(ctx.method);
      if (
        ctx.method === 'publickey' &&
        ctx.key.algo === allowed.type &&
        Buffer.compare(ctx.key.data, allowed.getPublicSSH()) === 0
      ) {
        if (!ctx.signature) return ctx.accept();
        if (ctx.blob && allowed.verify(ctx.blob, ctx.signature, ctx.hashAlgo) === true) {
          return ctx.accept();
        }
      }
      ctx.reject(['publickey']);
    });
    client.on('session', (accept) => {
      const session = accept();
      session.on('exec', (acc, _rej, info) => {
        commands.push(info.command);
        const stream = acc();
        stream.write(reply(info.command));
        stream.exit(0);
        stream.end();
      });
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const nas: FakeNas = {
    port: (server.address() as AddressInfo).port,
    fingerprint: hostKeyFingerprint(parsedHost.getPublicSSH()),
    auths,
    commands,
    close: () => new Promise((r) => server.close(() => r())),
  };
  servers.push(nas);
  return nas;
}

describe('real ssh2 client against a fake NAS', () => {
  const key = generateSshKey();

  it('generates an OpenSSH ed25519 key ssh2 can parse', () => {
    expect(key.privateKey).toContain('BEGIN OPENSSH PRIVATE KEY');
    expect(key.publicKey).toMatch(/^ssh-ed25519 /);
    expect(ssh2.utils.parseKey(key.privateKey)).not.toBeInstanceOf(Error);
  });

  it('scan reads the host key without authenticating', async () => {
    const nas = await fakeNas(key.publicKey, () => '');
    const r = await createSshClient().scan({ host: '127.0.0.1', port: nas.port });
    expect(r).toEqual({ fingerprint: nas.fingerprint, algo: 'ssh-ed25519' });
    expect(nas.auths).toHaveLength(0);
  });

  it('a wrong pin stops before authentication; nothing is executed', async () => {
    const nas = await fakeNas(key.publicKey, () => 'x');
    const err = await createSshClient()
      .open(
        { host: '127.0.0.1', port: nas.port, username: 'zentrale' },
        key.privateKey,
        'SHA256:' + 'C'.repeat(43),
      )
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SshFailure);
    expect((err as SshFailure).code).toBe('host_key_mismatch');
    expect(nas.auths).toHaveLength(0);
    expect(nas.commands).toHaveLength(0);
  });

  it('with the right pin: key auth, allowlisted command runs, others are refused locally', async () => {
    const nas = await fakeNas(key.publicKey, (c) => (c === 'uname -snrm' ? 'Linux nas\n' : ''));
    const s = await createSshClient().open(
      { host: '127.0.0.1', port: nas.port, username: 'zentrale' },
      key.privateKey,
      nas.fingerprint,
    );
    try {
      expect((await s.exec('uname -snrm')).stdout).toBe('Linux nas\n');
      await expect(s.exec('reboot')).rejects.toThrow(/not allowed/);
      await expect(s.exec('uname -snrm; reboot')).rejects.toThrow(/not allowed/);
    } finally {
      s.close();
    }
    expect(nas.commands).toEqual(['uname -snrm']);
  });

  it('a foreign key is not accepted', async () => {
    const other = generateSshKey();
    const nas = await fakeNas(other.publicKey, () => '');
    const err = await createSshClient()
      .open(
        { host: '127.0.0.1', port: nas.port, username: 'zentrale' },
        key.privateKey,
        nas.fingerprint,
      )
      .catch((e: unknown) => e);
    expect((err as SshFailure).code).toBe('auth');
  });

  it('output above the limit fails the command', async () => {
    const nas = await fakeNas(key.publicKey, () => 'x'.repeat(4096));
    const s = await createSshClient({ maxOutput: 1024 }).open(
      { host: '127.0.0.1', port: nas.port, username: 'zentrale' },
      key.privateKey,
      nas.fingerprint,
    );
    try {
      await expect(s.exec('df -P -k')).rejects.toBeInstanceOf(SshFailure);
    } finally {
      s.close();
    }
  });
});

describe('parsers', () => {
  it('mdstat with a healthy and an inactive array', () => {
    const r = parseMdstat(
      'Personalities : [raid1]\nmd1 : active raid1 sdb2[1] sda2[0]\n      9 blocks [2/2] [UU]\n\nmd2 : inactive sdc[0](S)\n      5 blocks\n',
    );
    expect(r).toEqual([
      { name: 'md1', level: 'raid1', active: true, expected: 2, up: 2, progress: null },
      { name: 'md2', level: 'unknown', active: false, expected: 0, up: 0, progress: null },
    ]);
  });
  it('smart: standby and failed', () => {
    expect(
      parseSmart({ code: 2, stdout: '', stderr: 'Device is in STANDBY mode, exit(2)' }).smart,
    ).toBe('standby');
    expect(
      parseSmart({ code: 8, stdout: '{"smart_status":{"passed":false}}', stderr: '' }).smart,
    ).toBe('failed');
  });
});

describe('generateSshKey', () => {
  it('every generated pair parses (ssh2 sometimes emits a malformed private key)', () => {
    for (let i = 0; i < 1500; i++) {
      const pair = generateSshKey();
      expect(ssh2.utils.parseKey(pair.privateKey)).not.toBeInstanceOf(Error);
      expect(ssh2.utils.parseKey(pair.publicKey)).not.toBeInstanceOf(Error);
    }
  });
});
