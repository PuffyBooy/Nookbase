import { PRINTER_CAMERA_MAX_BYTES, type PrinterCertPin } from '@hz/shared';
import { connectPinned, type TargetPolicy } from './tls.js';

/**
 * Camera of the P1/A1 families: TLS on port 6000, an 80-byte login (0x40, 0x3000,
 * 0, 0, user[32], access code[32]), then frames of a 16-byte header (payload size
 * little-endian first) plus one JPEG. grabFrame reads exactly one frame and closes.
 */

export class CameraError extends Error {
  constructor(readonly reason: 'unreachable' | 'pin_mismatch' | 'protocol' | 'timeout' | 'auth') {
    super(`camera ${reason}`);
    this.name = 'CameraError';
  }
}

export function cameraAuthPacket(user: string, code: string): Buffer {
  const b = Buffer.alloc(80);
  b.writeUInt32LE(0x40, 0);
  b.writeUInt32LE(0x3000, 4);
  b.write(user.slice(0, 32), 16, 'ascii');
  b.write(code.slice(0, 32), 48, 'ascii');
  return b;
}

export interface GrabOptions {
  host: string;
  port: number;
  pin: PrinterCertPin;
  user: string;
  code: string;
  timeoutMs: number;
  policy: TargetPolicy;
}

export async function grabFrame(opts: GrabOptions): Promise<Buffer> {
  let socket;
  try {
    socket = await connectPinned({
      host: opts.host,
      port: opts.port,
      pin: opts.pin,
      timeoutMs: opts.timeoutMs,
      policy: opts.policy,
    });
  } catch (err) {
    const reason = (err as { reason?: string }).reason;
    throw new CameraError(
      reason === 'pin_mismatch' ? 'pin_mismatch' : reason === 'timeout' ? 'timeout' : 'unreachable',
    );
  }
  const s = socket;
  return new Promise<Buffer>((resolve, reject) => {
    let buf = Buffer.alloc(0);
    const timer = setTimeout(() => finish(new CameraError('timeout')), opts.timeoutMs);
    const finish = (err: CameraError | null, frame?: Buffer): void => {
      clearTimeout(timer);
      s.destroy();
      if (frame) resolve(frame);
      else reject(err ?? new CameraError('protocol'));
    };
    s.on('data', (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      if (buf.length < 16) return;
      const size = buf.readUInt32LE(0);
      if (size < 4 || size > PRINTER_CAMERA_MAX_BYTES) {
        finish(new CameraError('protocol'));
        return;
      }
      if (buf.length < 16 + size) return;
      const jpeg = buf.subarray(16, 16 + size);
      const okStart = jpeg[0] === 0xff && jpeg[1] === 0xd8;
      const okEnd = jpeg[size - 2] === 0xff && jpeg[size - 1] === 0xd9;
      if (!okStart || !okEnd) finish(new CameraError('protocol'));
      else finish(null, Buffer.from(jpeg));
    });
    s.once('close', () => finish(new CameraError(buf.length === 0 ? 'auth' : 'protocol')));
    s.once('error', () => finish(new CameraError('unreachable')));
    s.write(cameraAuthPacket(opts.user, opts.code));
  });
}
