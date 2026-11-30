import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import net from 'node:net';

export type ScanResult =
  { kind: 'clean' } | { kind: 'infected'; signature: string } | { kind: 'failed' };

/** Virus scanner for uploads in quarantine. */
export interface Scanner {
  scan(path: string): Promise<ScanResult>;
}

/** One scan at most this long (connect, stream, answer). */
export const CLAMD_TIMEOUT_MS = 5 * 60_000;
const CHUNK = 64 * 1024;
const MAX_REPLY = 4096;

/** clamd's answer to INSTREAM: "stream: OK", "stream: <name> FOUND", or an error. */
export function parseClamdReply(reply: Buffer): ScanResult {
  const nul = reply.indexOf(0);
  const text = (nul === -1 ? reply : reply.subarray(0, nul)).toString('utf8').trim();
  if (text === 'stream: OK') return { kind: 'clean' };
  const m = /^stream: (.{1,200}) FOUND$/.exec(text);
  if (m?.[1]) {
    // A signature name is shown to the admin: plain characters only.
    const signature = m[1].replace(/[^A-Za-z0-9._:-]/g, '_').slice(0, 100);
    return { kind: 'infected', signature };
  }
  return { kind: 'failed' };
}

/**
 * clamd over TCP with the INSTREAM command (length-prefixed chunks, zero length ends).
 * The file is opened once with O_NOFOLLOW and streamed from that handle. Anything but a
 * clear "OK" or "FOUND" (clamd's StreamMaxLength, timeout, connection error) is `failed`,
 * so the file stays in quarantine.
 */
export class ClamdScanner implements Scanner {
  constructor(
    private readonly addr: { host: string; port: number },
    private readonly timeoutMs = CLAMD_TIMEOUT_MS,
  ) {}

  async scan(path: string): Promise<ScanResult> {
    let fh;
    try {
      fh = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    } catch {
      return { kind: 'failed' };
    }
    const handle = fh;
    try {
      return await new Promise<ScanResult>((resolve) => {
        const sock = net.connect(this.addr.port, this.addr.host);
        let reply = Buffer.alloc(0);
        let done = false;
        const finish = (r: ScanResult): void => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          sock.destroy();
          resolve(r);
        };
        const timer = setTimeout(() => finish({ kind: 'failed' }), this.timeoutMs);
        sock.on('error', () => finish({ kind: 'failed' }));
        sock.on('data', (chunk: Buffer) => {
          reply = Buffer.concat([reply, chunk]);
          if (reply.length > MAX_REPLY) finish({ kind: 'failed' });
          else if (reply.includes(0)) finish(parseClamdReply(reply));
        });
        sock.on('end', () => finish(parseClamdReply(reply)));
        sock.on('connect', () => {
          void (async () => {
            sock.write('zINSTREAM\0');
            const buf = Buffer.alloc(CHUNK);
            let pos = 0;
            for (;;) {
              if (done) return;
              const { bytesRead } = await handle.read(buf, 0, CHUNK, pos);
              if (bytesRead === 0) break;
              pos += bytesRead;
              const len = Buffer.alloc(4);
              len.writeUInt32BE(bytesRead, 0);
              const ok = sock.write(Buffer.concat([len, buf.subarray(0, bytesRead)]));
              if (!ok) {
                await new Promise<void>((r) => {
                  const go = (): void => {
                    sock.off('drain', go);
                    sock.off('close', go);
                    r();
                  };
                  sock.once('drain', go);
                  sock.once('close', go);
                });
              }
            }
            if (!done) sock.write(Buffer.alloc(4));
          })().catch(() => finish({ kind: 'failed' }));
        });
      });
    } finally {
      await handle.close().catch(() => undefined);
    }
  }
}
