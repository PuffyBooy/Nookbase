import { createHash } from 'node:crypto';
import { mkdtemp, readdir, readFile, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  OOKLA_CLI_VERSION,
  OOKLA_DOWNLOAD_HOST,
  rpcParamsByAction,
  speedtestDataSchema,
} from '@hz/shared';
import { ExecPolicyError, isOoklaCall, OOKLA_FIXED_ARGS, runOoklaCli } from '../src/exec.js';
import {
  extractFromTar,
  installOokla,
  MAX_OUTPUT_BYTES,
  MAX_TARBALL_BYTES,
  ooklaArch,
  ooklaArgs,
  ooklaBinPath,
  ooklaInstallDir,
  OOKLA_SHA256,
  OOKLA_TARBALLS,
  parseOoklaOutput,
  runOokla,
  type OoklaArch,
} from '../src/actions/ookla.js';
import { ActionError } from '../src/actions/types.js';

const ARCHES: OoklaArch[] = ['x86_64', 'aarch64', 'armhf'];
const ACCEPT = { acceptLicense: true, acceptGdpr: true } as const;

/** One ustar entry (type '0' file, '2' symlink). */
function tarEntry(name: string, body: Buffer, type = '0'): Buffer {
  const h = Buffer.alloc(512);
  h.write(name, 0, 100, 'utf8');
  h.write('0000755\0', 100);
  h.write('0000000\0', 108);
  h.write('0000000\0', 116);
  h.write(`${body.length.toString(8).padStart(11, '0')}\0`, 124);
  h.write('00000000000\0', 136);
  h.write('        ', 148);
  h.write(type, 156);
  h.write('ustar\0', 257);
  h.write('00', 263);
  let sum = 0;
  for (const b of h) sum += b;
  h.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148);
  const pad = Buffer.alloc((512 - (body.length % 512)) % 512);
  return Buffer.concat([h, body, pad]);
}

function tgz(entries: Buffer[]): Buffer {
  return gzipSync(Buffer.concat([...entries, Buffer.alloc(1024)]));
}

const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');
const pinsFor = (b: Buffer) => ({ x86_64: sha(b), aarch64: sha(b), armhf: sha(b) });

/** A stand-in for the CLI: records its argv, prints $HOME/out.json, exits with $HOME/code. */
const FAKE_CLI = Buffer.from(
  [
    '#!/bin/sh',
    'printf "%s\\n" "$@" > "$HOME/args.txt"',
    'cat "$HOME/out.json"',
    'exit "$(cat "$HOME/code" 2>/dev/null || echo 0)"',
    '',
  ].join('\n'),
);

interface Calls {
  urls: string[];
  inits: RequestInit[];
}

function fakeFetch(body: Buffer, calls: Calls, init: ResponseInit = { status: 200 }) {
  return (async (url: URL | string, i?: RequestInit) => {
    calls.urls.push(String(url));
    calls.inits.push(i ?? {});
    return new Response(new Uint8Array(body), init);
  }) as typeof fetch;
}

const OOKLA_JSON = {
  type: 'result',
  timestamp: '2026-11-29T10:00:00Z',
  ping: { jitter: 0.84, latency: 7.412, low: 6.9, high: 8.1 },
  download: { bandwidth: 11_750_000, bytes: 120_000_000, elapsed: 10_200 },
  upload: { bandwidth: 5_000_000, bytes: 50_000_000, elapsed: 9_800 },
  packetLoss: 0,
  isp: 'Example ISP',
  server: {
    id: 12345,
    host: 'speedtest.example.net',
    port: 8080,
    name: 'Magenta\u0007',
    location: 'Wien',
    country: 'Austria',
  },
  result: { id: 'x', url: 'https://www.speedtest.net/result/c/x' },
};

let dataDir: string;
let calls: Calls;
beforeEach(async () => {
  dataDir = await mkdtemp(path.join(tmpdir(), 'hz-ookla-'));
  calls = { urls: [], inits: [] };
});
afterEach(() => undefined);

async function installFake(): Promise<void> {
  const archive = tgz([
    tarEntry('speedtest.5', Buffer.from('man')),
    tarEntry('speedtest', FAKE_CLI),
  ]);
  await installOokla(ACCEPT, dataDir, {
    fetch: fakeFetch(archive, calls),
    arch: 'x64',
    pins: pinsFor(archive),
  });
}

describe('ookla: download source', () => {
  it('every tarball URL is https://install.speedtest.net with the pinned version', () => {
    expect(OOKLA_DOWNLOAD_HOST).toBe('install.speedtest.net');
    for (const arch of ARCHES) {
      const u = new URL(OOKLA_TARBALLS[arch]);
      expect(u.protocol).toBe('https:');
      expect(u.hostname).toBe('install.speedtest.net');
      expect(u.port).toBe('');
      expect(u.pathname).toBe(`/app/cli/ookla-speedtest-${OOKLA_CLI_VERSION}-linux-${arch}.tgz`);
      expect(OOKLA_SHA256[arch]).toMatch(/^[0-9a-f]{64}$/);
    }
    expect(new Set(Object.values(OOKLA_SHA256)).size).toBe(3);
  });

  it.each([
    ['x64', 'x86_64'],
    ['arm64', 'aarch64'],
    ['arm', 'armhf'],
  ] as const)('arch %s downloads only the %s tarball, without redirects', async (node, arch) => {
    const archive = tgz([tarEntry('speedtest', FAKE_CLI)]);
    await installOokla(ACCEPT, dataDir, {
      fetch: fakeFetch(archive, calls),
      arch: node,
      pins: pinsFor(archive),
    });
    expect(calls.urls).toEqual([OOKLA_TARBALLS[arch]]);
    expect(calls.inits[0]?.redirect).toBe('error');
    expect(calls.inits[0]?.credentials).toBe('omit');
  });

  it('an unsupported CPU downloads nothing', async () => {
    expect(ooklaArch('ia32')).toBeNull();
    await expect(
      installOokla(ACCEPT, dataDir, { fetch: fakeFetch(Buffer.alloc(0), calls), arch: 'ia32' }),
    ).rejects.toMatchObject({ code: 'failed' });
    expect(calls.urls).toEqual([]);
  });

  it('other pins are only possible in tests', async () => {
    const env = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    try {
      await expect(
        installOokla(ACCEPT, dataDir, {
          fetch: fakeFetch(Buffer.alloc(0), calls),
          pins: pinsFor(Buffer.alloc(0)),
        }),
      ).rejects.toThrow('fixed');
    } finally {
      process.env.NODE_ENV = env;
    }
    expect(calls.urls).toEqual([]);
  });
});

describe('ookla: install refusals', () => {
  it('refuses without both acceptances (even if the schema was skipped)', async () => {
    for (const p of [
      { acceptLicense: false, acceptGdpr: true },
      { acceptLicense: true, acceptGdpr: false },
      {},
    ]) {
      await expect(
        installOokla(p as never, dataDir, { fetch: fakeFetch(Buffer.alloc(0), calls) }),
      ).rejects.toMatchObject({ code: 'not_allowed' });
    }
    expect(calls.urls).toEqual([]);
    expect(rpcParamsByAction['speedtest.install'].safeParse({}).success).toBe(false);
  });

  it('refuses a checksum mismatch and writes nothing', async () => {
    // The real pins never match a self-built archive.
    const archive = tgz([tarEntry('speedtest', FAKE_CLI)]);
    await expect(
      installOokla(ACCEPT, dataDir, { fetch: fakeFetch(archive, calls), arch: 'x64' }),
    ).rejects.toMatchObject({ code: 'failed', message: expect.stringContaining('checksum') });
    expect(await readdir(dataDir)).toEqual([]);
    // A pin for another archive is a mismatch too.
    await expect(
      installOokla(ACCEPT, dataDir, {
        fetch: fakeFetch(archive, calls),
        arch: 'x64',
        pins: pinsFor(Buffer.from('other')),
      }),
    ).rejects.toMatchObject({ code: 'failed' });
    expect(await readdir(dataDir)).toEqual([]);
  });

  it('refuses redirects, error statuses and oversized downloads', async () => {
    const archive = tgz([tarEntry('speedtest', FAKE_CLI)]);
    const pins = pinsFor(archive);
    for (const init of [
      { status: 302, headers: { location: 'https://evil.example/x' } },
      { status: 404 },
    ]) {
      await expect(
        installOokla(ACCEPT, dataDir, {
          fetch: fakeFetch(archive, calls, init),
          arch: 'x64',
          pins,
        }),
      ).rejects.toMatchObject({ code: 'failed' });
    }
    const big = Buffer.alloc(MAX_TARBALL_BYTES + 1);
    await expect(
      installOokla(ACCEPT, dataDir, {
        fetch: fakeFetch(big, calls),
        arch: 'x64',
        pins: pinsFor(big),
      }),
    ).rejects.toMatchObject({ code: 'failed', message: 'download too large' });
    expect(await readdir(dataDir)).toEqual([]);
  });

  it('takes only the regular file "speedtest" from the tarball', () => {
    const ok = Buffer.concat([
      tarEntry('../speedtest', Buffer.from('evil')),
      tarEntry('bin/speedtest', Buffer.from('evil')),
      tarEntry('speedtest', Buffer.from('target'), '2'),
      tarEntry('./speedtest', Buffer.from('good')),
      Buffer.alloc(1024),
    ]);
    expect(extractFromTar(ok).toString()).toBe('good');
    const none = Buffer.concat([
      tarEntry('speedtest', Buffer.from('/bin/sh'), '2'),
      tarEntry('../speedtest', Buffer.from('evil')),
      Buffer.alloc(1024),
    ]);
    expect(() => extractFromTar(none)).toThrow(ActionError);
  });

  it('installs 0700 into <data>/speedtest-cli/<version>/speedtest', async () => {
    await installFake();
    const bin = ooklaBinPath(dataDir);
    expect(bin).toBe(path.join(dataDir, 'speedtest-cli', OOKLA_CLI_VERSION, 'speedtest'));
    expect(await readFile(bin)).toEqual(FAKE_CLI);
    expect((await stat(bin)).mode & 0o777).toBe(0o700);
    expect((await stat(ooklaInstallDir(dataDir))).mode & 0o777).toBe(0o700);
    expect(await readdir(ooklaInstallDir(dataDir))).toEqual(['speedtest']);
  });
});

describe('ookla: run', () => {
  it('not installed answers not_found (the core then falls back to Cloudflare)', async () => {
    await expect(
      runOokla({ engine: 'ookla', maxSeconds: 10, maxBytes: 1 << 20 }, { dataDir }),
    ).rejects.toMatchObject({ code: 'not_found' });
  });

  it('runs with the fixed argv only and parses the JSON', async () => {
    await installFake();
    const dir = ooklaInstallDir(dataDir);
    await writeFile(path.join(dir, 'out.json'), `${JSON.stringify(OOKLA_JSON)}\n`);
    const r = await runOokla({ engine: 'ookla', maxSeconds: 10, maxBytes: 1 << 20 }, { dataDir });
    expect(speedtestDataSchema.parse(r)).toEqual(r);
    expect(r).toEqual({
      engine: 'ookla',
      downloadMbps: 94,
      uploadMbps: 40,
      latencyMs: 7.4,
      jitterMs: 0.8,
      downloadBytes: 120_000_000,
      uploadBytes: 50_000_000,
      durationMs: 20_000,
      colo: null,
      ooklaServer: { id: 12345, name: 'Magenta', location: 'Wien' },
    });
    expect(await readFile(path.join(dir, 'args.txt'), 'utf8')).toBe(
      '--accept-license\n--accept-gdpr\n--format=json\n',
    );
    await runOokla(
      { engine: 'ookla', ooklaServerId: 4711, maxSeconds: 10, maxBytes: 1 << 20 },
      { dataDir },
    );
    expect(await readFile(path.join(dir, 'args.txt'), 'utf8')).toBe(
      '--accept-license\n--accept-gdpr\n--format=json\n--server-id=4711\n',
    );
  });

  it('a non-zero exit, unreadable or oversized output fails without echoing it', async () => {
    await installFake();
    const dir = ooklaInstallDir(dataDir);
    const p = { engine: 'ookla' as const, maxSeconds: 10, maxBytes: 1 << 20 };
    await writeFile(path.join(dir, 'out.json'), 'SECRET-ish output');
    await writeFile(path.join(dir, 'code'), '2');
    const e = await runOokla(p, { dataDir }).catch((err: unknown) => err);
    expect(e).toMatchObject({ code: 'failed', message: 'Ookla CLI exited with 2' });
    await writeFile(path.join(dir, 'code'), '0');
    await expect(runOokla(p, { dataDir })).rejects.toMatchObject({
      message: 'unreadable Ookla output',
    });
    await writeFile(path.join(dir, 'out.json'), 'x'.repeat(MAX_OUTPUT_BYTES + 10));
    await expect(runOokla(p, { dataDir })).rejects.toMatchObject({ message: 'output too large' });
  });

  it('refuses a symlinked binary', async () => {
    await installFake();
    const bin = ooklaBinPath(dataDir);
    const { unlink } = await import('node:fs/promises');
    await unlink(bin);
    await symlink('/bin/sh', bin);
    await expect(
      runOokla({ engine: 'ookla', maxSeconds: 10, maxBytes: 1 << 20 }, { dataDir }),
    ).rejects.toMatchObject({ code: 'failed' });
  });
});

describe('ookla: exec policy (no free-form arguments)', () => {
  const bin = (d: string) => path.join(d, 'speedtest-cli', OOKLA_CLI_VERSION, 'speedtest');

  it('only the exact binary path and the fixed flags plus a numeric server id', () => {
    const d = '/data';
    const fixed = [...OOKLA_FIXED_ARGS];
    expect(isOoklaCall(bin(d), fixed, d, OOKLA_CLI_VERSION)).toBe(true);
    expect(isOoklaCall(bin(d), [...fixed, '--server-id=4711'], d, OOKLA_CLI_VERSION)).toBe(true);
    for (const args of [
      [],
      ['--help'],
      fixed.slice(0, 2),
      [...fixed].reverse(),
      [...fixed, '--server-id=0'],
      [...fixed, '--server-id=1;id'],
      [...fixed, '--server-id=12345678901'],
      [...fixed, '--host=evil.example'],
      [...fixed, '--server-id=1', '--server-id=2'],
      [...fixed, '--format=json', '--output-header'],
    ]) {
      expect(isOoklaCall(bin(d), args, d, OOKLA_CLI_VERSION), args.join(' ')).toBe(false);
    }
    for (const file of [
      '/bin/sh',
      'speedtest',
      '/tmp/speedtest-cli/1.2.0/speedtest',
      bin('/other'),
      path.join(d, 'speedtest-cli', '9.9.9', 'speedtest'),
      `${bin(d)}/../speedtest`,
    ]) {
      expect(isOoklaCall(file, fixed, d, OOKLA_CLI_VERSION), file).toBe(false);
    }
    expect(() => runOoklaCli('/bin/sh', ['-c', 'id'], { dataDir: d, version: '1.2.0' })).toThrow(
      ExecPolicyError,
    );
  });

  it('ooklaArgs builds the argv from a validated number only', () => {
    expect(ooklaArgs(undefined)).toEqual([...OOKLA_FIXED_ARGS]);
    expect(ooklaArgs(7)).toEqual([...OOKLA_FIXED_ARGS, '--server-id=7']);
    for (const bad of [0, -1, 1.5, 2 ** 31, Number.NaN]) {
      expect(() => ooklaArgs(bad)).toThrow(ActionError);
    }
  });

  it('parseOoklaOutput: last result line wins, log lines and junk ignored, names cleaned', () => {
    const log = JSON.stringify({ type: 'log', level: 'warning', message: 'x' });
    const r = parseOoklaOutput(`${log}\nnot json\n${JSON.stringify(OOKLA_JSON)}\n`);
    expect(r.ooklaServer?.name).toBe('Magenta');
    expect(() => parseOoklaOutput(log)).toThrow('unreadable');
    expect(() =>
      parseOoklaOutput(JSON.stringify({ ...OOKLA_JSON, download: { bandwidth: -1 } })),
    ).toThrow('unreadable');
    const long = { ...OOKLA_JSON, server: { ...OOKLA_JSON.server, name: 'n'.repeat(400) } };
    expect(parseOoklaOutput(JSON.stringify(long)).ooklaServer?.name).toHaveLength(80);
  });
});
