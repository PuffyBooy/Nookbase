import { accessSync, constants } from 'node:fs';
import { createServer, type Server, type Socket } from 'node:net';
import { PRINTER_CAMERA_MAX_BYTES, type PrinterCertPin } from '@hz/shared';
import { spawnFile, type Spawner } from '../exec.js';
import { CameraError } from './camera.js';
import { connectPinned, type TargetPolicy } from './tls.js';

/**
 * Camera of the X1, P2S and H2 families: RTSP over TLS on port 322. ffmpeg cannot pin a
 * certificate, so it never talks to the printer itself: the agent opens a one-shot
 * bridge on 127.0.0.1 (random port, one connection), dials the printer with the pinned
 * TLS check of tls.ts and pipes plain RTSP (interleaved over TCP) through it. ffmpeg
 * gets a fixed argument list and reads exactly one frame as JPEG.
 *
 * ffmpeg is optional (not in the default agent image). Without it the camera state is
 * `no_ffmpeg` and the UI says so.
 */

/**
 * How ffmpeg is started: through the agent's exec wrapper (exec.ts, `ffmpeg` in PROGRAMS,
 * fixed PATH, no shell, minimal env). Tests: a test spawner with node + a fake script.
 */
export interface FfmpegCmd {
  cmd: string;
  prefix: readonly string[];
  spawn: Spawner;
}

const FFMPEG_PATHS = ['/usr/bin/ffmpeg', '/usr/local/bin/ffmpeg'];

/** The first executable ffmpeg from a fixed list (never from PATH or config). */
export function findFfmpeg(paths: readonly string[] = FFMPEG_PATHS): FfmpegCmd | null {
  for (const p of paths) {
    try {
      accessSync(p, constants.X_OK);
      // Started by name: exec.ts resolves it on its fixed PATH (CHILD_ENV).
      return { cmd: 'ffmpeg', prefix: [], spawn: spawnFile };
    } catch {
      // next
    }
  }
  return null;
}

/** Fixed argv: one frame over RTSP/TCP from the local bridge, JPEG on stdout. */
export function ffmpegArgs(url: string): string[] {
  return [
    '-nostdin',
    '-hide_banner',
    '-loglevel',
    'error',
    '-rtsp_transport',
    'tcp',
    '-i',
    url,
    '-frames:v',
    '1',
    '-f',
    'image2pipe',
    '-c:v',
    'mjpeg',
    '-q:v',
    '5',
    'pipe:1',
  ];
}

export interface RtspsGrabOptions {
  host: string;
  port: number;
  pin: PrinterCertPin;
  user: string;
  code: string;
  timeoutMs: number;
  policy: TargetPolicy;
  ffmpeg: FfmpegCmd;
}

function isJpeg(b: Buffer): boolean {
  return (
    b.length >= 4 && b[0] === 0xff && b[1] === 0xd8 && b[b.length - 2] === 0xff && b.at(-1) === 0xd9
  );
}

export async function grabRtspsFrame(o: RtspsGrabOptions): Promise<Buffer> {
  // The access code is alphanumeric (printerAccessCodeSchema), so it is URL-safe as is.
  if (!/^[A-Za-z0-9]+$/.test(o.code) || !/^[a-z]+$/.test(o.user)) {
    throw new CameraError('auth');
  }
  let bridgeError: CameraError | null = null;
  const sockets: Socket[] = [];
  const server: Server = createServer({ pauseOnConnect: true }, (local) => {
    sockets.push(local);
    // One connection only; anything after the first is refused.
    server.close();
    if (sockets.length > 1 || local.remoteAddress !== '127.0.0.1') {
      local.destroy();
      return;
    }
    connectPinned({
      host: o.host,
      port: o.port,
      pin: o.pin,
      timeoutMs: o.timeoutMs,
      policy: o.policy,
    }).then(
      (remote) => {
        sockets.push(remote);
        local.pipe(remote);
        remote.pipe(local);
        local.resume();
        local.once('close', () => remote.destroy());
        remote.once('close', () => local.destroy());
        local.on('error', () => remote.destroy());
        remote.on('error', () => local.destroy());
      },
      (err: unknown) => {
        const reason = (err as { reason?: string }).reason;
        bridgeError = new CameraError(
          reason === 'pin_mismatch'
            ? 'pin_mismatch'
            : reason === 'timeout'
              ? 'timeout'
              : 'unreachable',
        );
        local.destroy();
      },
    );
  });
  server.on('error', () => undefined);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address();
  const localPort = typeof addr === 'object' && addr ? addr.port : 0;
  const url = `rtsp://${o.user}:${o.code}@127.0.0.1:${localPort}/streaming/live/1`;

  try {
    // stderr is dropped: ffmpeg may print the URL (with the code) in its errors.
    const chunks: Buffer[] = [];
    let size = 0;
    const handle = o.ffmpeg.spawn(
      o.ffmpeg.cmd,
      [...o.ffmpeg.prefix, ...ffmpegArgs(url)],
      {
        onStdout: (c) => {
          size += c.length;
          if (size <= PRINTER_CAMERA_MAX_BYTES) chunks.push(c);
        },
        onStderr: () => undefined,
      },
      {
        timeoutMs: o.timeoutMs,
        // stdout + stderr together; a frame never needs more.
        maxOutputBytes: PRINTER_CAMERA_MAX_BYTES + 64 * 1024,
      },
    );
    const r = await handle.done;
    const out = Buffer.concat(chunks);
    if (bridgeError) throw bridgeError;
    if (r.error === 'timeout') throw new CameraError('timeout');
    if (r.error === 'not_found' || r.error === 'spawn_failed') throw new CameraError('unreachable');
    if (r.code === 0 && size <= PRINTER_CAMERA_MAX_BYTES && isJpeg(out)) return out;
    throw new CameraError(sockets.length === 0 ? 'unreachable' : 'protocol');
  } finally {
    server.close();
    for (const s of sockets) s.destroy();
  }
}
