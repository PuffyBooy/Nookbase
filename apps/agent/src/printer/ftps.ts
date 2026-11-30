import type { TLSSocket } from 'node:tls';
import type { PrinterCertPin, PrinterFile } from '@hz/shared';
import { printerFileNameSchema } from '@hz/shared';
import { connectPinned, PrinterTlsError, type TargetPolicy } from './tls.js';

/**
 * Minimal FTPS client (implicit TLS, port 990) for the storage of a Bambu printer:
 * login, LIST, STOR (streamed), DELE. Both the control and the data connection are
 * verified against the pinned certificate; the data connection reuses the TLS
 * session of the control connection (the printer requires it) and always goes to
 * the control connection's address (the address in the PASV answer is ignored,
 * so a printer cannot point the agent anywhere else). Arguments never contain a
 * line break (names are checked with printerFileNameSchema before).
 */

export const FTPS_MAX_LIST_BYTES = 1024 * 1024;
const LINE_MAX = 8 * 1024;

export class FtpsError extends Error {
  constructor(
    readonly reason: 'auth' | 'unreachable' | 'pin_mismatch' | 'protocol' | 'not_found' | 'timeout',
  ) {
    super(`ftps ${reason}`);
    this.name = 'FtpsError';
  }
}

interface Reply {
  code: number;
  text: string;
}

export interface FtpsOptions {
  host: string;
  pin: PrinterCertPin;
  user: string;
  password: string;
  timeoutMs?: number;
  /** Control port (990; tests use the fake printer's port with a test policy). */
  port: number;
  policy: TargetPolicy;
}

function wrapTls(err: unknown): FtpsError {
  if (err instanceof FtpsError) return err;
  if (err instanceof PrinterTlsError) {
    return new FtpsError(
      err.reason === 'pin_mismatch'
        ? 'pin_mismatch'
        : err.reason === 'timeout'
          ? 'timeout'
          : 'unreachable',
    );
  }
  return new FtpsError('unreachable');
}

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

/** Parses one Unix `ls -l` line of a regular file; null for directories or junk. */
export function parseListLine(line: string, now = new Date()): PrinterFile | null {
  const m =
    /^-\S{9}\s+\d+\s+\S+\s+\S+\s+(\d+)\s+([A-Za-z]{3})\s+(\d{1,2})\s+(\d{1,2}:\d{2}|\d{4})\s+(.+)$/.exec(
      line.trim(),
    );
  if (!m) return null;
  const [, size, mon, day, timeOrYear, name] = m as unknown as [
    string,
    string,
    string,
    string,
    string,
    string,
  ];
  const parsed = printerFileNameSchema.safeParse(name);
  if (!parsed.success) return null;
  const month = MONTHS.indexOf(mon.toLowerCase());
  let modifiedAt: string | null = null;
  if (month >= 0) {
    let d: Date;
    if (timeOrYear.includes(':')) {
      const [h, mi] = timeOrYear.split(':').map(Number) as [number, number];
      d = new Date(Date.UTC(now.getUTCFullYear(), month, Number(day), h, mi));
      if (d.getTime() > now.getTime() + 86_400_000) d.setUTCFullYear(d.getUTCFullYear() - 1);
    } else {
      d = new Date(Date.UTC(Number(timeOrYear), month, Number(day)));
    }
    modifiedAt = Number.isFinite(d.getTime()) ? d.toISOString() : null;
  }
  return { name: parsed.data, bytes: Math.min(Number(size), Number.MAX_SAFE_INTEGER), modifiedAt };
}

export class FtpsClient {
  private socket: TLSSocket | null = null;
  private buf = '';
  private lines: string[] = [];
  private waiter: (() => void) | null = null;
  private closed = false;
  private readonly timeoutMs: number;

  constructor(private readonly opts: FtpsOptions) {
    this.timeoutMs = opts.timeoutMs ?? 15_000;
  }

  async connect(): Promise<void> {
    try {
      this.socket = await connectPinned({
        host: this.opts.host,
        port: this.opts.port,
        pin: this.opts.pin,
        timeoutMs: this.timeoutMs,
        policy: this.opts.policy,
      });
    } catch (err) {
      throw wrapTls(err);
    }
    this.socket.setEncoding('utf8');
    this.socket.on('data', (d: string) => {
      this.buf += d;
      if (this.buf.length > LINE_MAX * 4) {
        this.close();
        return;
      }
      let i: number;
      while ((i = this.buf.indexOf('\n')) >= 0) {
        this.lines.push(this.buf.slice(0, i).replace(/\r$/, ''));
        this.buf = this.buf.slice(i + 1);
      }
      this.wake();
    });
    this.socket.on('close', () => {
      this.closed = true;
      this.wake();
    });
    this.socket.on('error', () => {
      this.closed = true;
      this.wake();
    });
    await this.expect([220]);
    await this.send(`USER ${this.opts.user}`, [331, 230]).then(async (r) => {
      if (r.code === 331) {
        const p = await this.cmd(`PASS ${this.opts.password}`);
        if (p.code === 530) throw new FtpsError('auth');
        if (p.code !== 230 && p.code !== 202) throw new FtpsError('protocol');
      }
    });
    await this.send('PBSZ 0', [200]);
    await this.send('PROT P', [200]);
    await this.send('TYPE I', [200]);
  }

  private wake(): void {
    const w = this.waiter;
    this.waiter = null;
    w?.();
  }

  private async nextLine(deadline: number): Promise<string> {
    for (;;) {
      const l = this.lines.shift();
      if (l !== undefined) return l;
      if (this.closed) throw new FtpsError('unreachable');
      const left = deadline - Date.now();
      if (left <= 0) throw new FtpsError('timeout');
      await new Promise<void>((resolve) => {
        const t = setTimeout(() => {
          this.waiter = null;
          resolve();
        }, left);
        this.waiter = () => {
          clearTimeout(t);
          resolve();
        };
      });
    }
  }

  /** Reads one (possibly multi-line) reply. */
  private async reply(): Promise<Reply> {
    const deadline = Date.now() + this.timeoutMs;
    const first = await this.nextLine(deadline);
    const m = /^(\d{3})([ -])(.*)$/.exec(first);
    if (!m) throw new FtpsError('protocol');
    const code = Number(m[1]);
    let text = m[3] ?? '';
    if (m[2] === '-') {
      for (let n = 0; n < 200; n++) {
        const l = await this.nextLine(deadline);
        if (l.startsWith(`${m[1]} `)) {
          text += `\n${l.slice(4)}`;
          return { code, text };
        }
      }
      throw new FtpsError('protocol');
    }
    return { code, text };
  }

  private async expect(codes: number[]): Promise<Reply> {
    const r = await this.reply();
    if (!codes.includes(r.code))
      throw new FtpsError(r.code === 530 ? 'auth' : r.code === 550 ? 'not_found' : 'protocol');
    return r;
  }

  private async cmd(line: string): Promise<Reply> {
    if (/[\r\n]/.test(line) || !this.socket || this.closed) throw new FtpsError('protocol');
    this.socket.write(`${line}\r\n`);
    return this.reply();
  }

  private async send(line: string, codes: number[]): Promise<Reply> {
    const r = await this.cmd(line);
    if (!codes.includes(r.code))
      throw new FtpsError(r.code === 530 ? 'auth' : r.code === 550 ? 'not_found' : 'protocol');
    return r;
  }

  /** PASV, then a verified TLS data connection to the control host (never the PASV host). */
  private async openData(): Promise<TLSSocket> {
    const r = await this.send('PASV', [227]);
    const m = /(\d{1,3}),(\d{1,3}),(\d{1,3}),(\d{1,3}),(\d{1,3}),(\d{1,3})/.exec(r.text);
    if (!m) throw new FtpsError('protocol');
    const port = Number(m[5]) * 256 + Number(m[6]);
    if (port < 1024 || port > 65535) throw new FtpsError('protocol');
    try {
      return await connectPinned({
        host: this.opts.host,
        port,
        pin: this.opts.pin,
        timeoutMs: this.timeoutMs,
        session: this.socket?.getSession(),
        dataPort: true,
        policy: this.opts.policy,
      });
    } catch (err) {
      throw wrapTls(err);
    }
  }

  async list(dir: string): Promise<PrinterFile[]> {
    if (dir !== '/') throw new FtpsError('protocol');
    await this.send(`CWD ${dir}`, [250]);
    const data = await this.openData();
    const chunks: Buffer[] = [];
    let total = 0;
    const done = new Promise<void>((resolve, reject) => {
      data.on('data', (c: Buffer) => {
        total += c.length;
        if (total > FTPS_MAX_LIST_BYTES) {
          data.destroy();
          reject(new FtpsError('protocol'));
          return;
        }
        chunks.push(c);
      });
      data.once('end', () => resolve());
      data.once('close', () => resolve());
      data.once('error', () => reject(new FtpsError('unreachable')));
    });
    await this.send('LIST', [125, 150]);
    await done;
    await this.expect([226, 250]);
    const now = new Date();
    return Buffer.concat(chunks)
      .toString('utf8')
      .split(/\r?\n/)
      .map((l) => parseListLine(l, now))
      .filter((f): f is PrinterFile => f !== null)
      .slice(0, 500);
  }

  /** Starts STOR; write() the bytes, then finish(). */
  async store(name: string): Promise<FtpsUpload> {
    const n = printerFileNameSchema.parse(name);
    const data = await this.openData();
    await this.send(`STOR ${n}`, [125, 150]);
    return new FtpsUpload(data, () => this.expect([226, 250]).then(() => undefined));
  }

  async remove(name: string): Promise<void> {
    const n = printerFileNameSchema.parse(name);
    await this.send(`DELE ${n}`, [250]);
  }

  close(): void {
    if (this.socket && !this.closed) {
      try {
        this.socket.write('QUIT\r\n');
      } catch {
        // gone already
      }
    }
    this.closed = true;
    this.socket?.destroy();
    this.wake();
  }
}

/** Data side of one STOR. */
export class FtpsUpload {
  private failed = false;

  constructor(
    private readonly data: TLSSocket,
    private readonly confirm: () => Promise<void>,
  ) {
    data.on('error', () => {
      this.failed = true;
    });
  }

  async write(chunk: Buffer): Promise<void> {
    if (this.failed || this.data.destroyed) throw new FtpsError('unreachable');
    if (!this.data.write(chunk)) {
      await new Promise<void>((resolve, reject) => {
        const onDrain = (): void => {
          this.data.off('close', onClose);
          resolve();
        };
        const onClose = (): void => {
          this.data.off('drain', onDrain);
          reject(new FtpsError('unreachable'));
        };
        this.data.once('drain', onDrain);
        this.data.once('close', onClose);
      });
    }
  }

  async finish(): Promise<void> {
    if (this.failed) throw new FtpsError('unreachable');
    await new Promise<void>((resolve) => this.data.end(resolve));
    await this.confirm();
  }

  abort(): void {
    this.data.destroy();
  }
}
