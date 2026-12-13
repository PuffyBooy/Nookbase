import { connect, type Socket } from 'node:net';

/*
 * Minimal ADB client (TCP transport, no host adb server, no binary). Speaks the ADB
 * wire protocol directly to adbd of the virtual Android (Redroid) for one stream per
 * connection: `exec:<cmd>` (raw stdout, no PTY) and `sync:` (push one file).
 *
 * Only adbd without key authorization is supported (Redroid ships with
 * ro.adb.secure=0). A device that asks for a key is refused with kind `auth`; the
 * core never shows an "allow USB debugging" prompt it could not answer.
 *
 * The command strings come only from android.ts (fixed texts and checked numbers),
 * never from a request.
 */

const A_SYNC = 0x434e5953;
const A_CNXN = 0x4e584e43;
const A_OPEN = 0x4e45504f;
const A_OKAY = 0x59414b4f;
const A_CLSE = 0x45534c43;
const A_WRTE = 0x45545257;
const A_AUTH = 0x48545541;
const VERSION = 0x01000001;
const MAX_PAYLOAD = 256 * 1024;
const HEADER = 24;

export type AdbErrorKind = 'connect' | 'auth' | 'timeout' | 'protocol' | 'refused' | 'too_big';

export class AdbError extends Error {
  constructor(
    readonly kind: AdbErrorKind,
    message: string = kind,
  ) {
    super(message);
    this.name = 'AdbError';
  }
}

interface Packet {
  cmd: number;
  arg0: number;
  arg1: number;
  data: Buffer;
}

function encode(cmd: number, arg0: number, arg1: number, data: Buffer = Buffer.alloc(0)): Buffer {
  const h = Buffer.alloc(HEADER);
  let sum = 0;
  for (const b of data) sum = (sum + b) >>> 0;
  h.writeUInt32LE(cmd, 0);
  h.writeUInt32LE(arg0 >>> 0, 4);
  h.writeUInt32LE(arg1 >>> 0, 8);
  h.writeUInt32LE(data.length, 12);
  h.writeUInt32LE(sum, 16);
  h.writeUInt32LE((cmd ^ 0xffffffff) >>> 0, 20);
  return Buffer.concat([h, data]);
}

/** One TCP connection to adbd: packets in order, with one overall deadline. */
class Connection {
  private buf = Buffer.alloc(0);
  private readonly queue: Packet[] = [];
  private waiter: { resolve: (p: Packet) => void; reject: (e: Error) => void } | null = null;
  private failure: Error | null = null;
  private readonly timer: NodeJS.Timeout;
  maxPayload = 4096;

  constructor(
    private readonly sock: Socket,
    timeoutMs: number,
  ) {
    this.timer = setTimeout(() => this.fail(new AdbError('timeout')), timeoutMs);
    sock.on('data', (d: Buffer) => this.feed(d));
    sock.on('error', () => this.fail(new AdbError('connect')));
    sock.on('close', () => this.fail(new AdbError('protocol', 'closed')));
  }

  private feed(d: Buffer): void {
    this.buf = Buffer.concat([this.buf, d]);
    while (this.buf.length >= HEADER) {
      const len = this.buf.readUInt32LE(12);
      const cmd = this.buf.readUInt32LE(0);
      if (len > MAX_PAYLOAD || this.buf.readUInt32LE(20) !== (cmd ^ 0xffffffff) >>> 0) {
        this.fail(new AdbError('protocol', 'bad packet'));
        return;
      }
      if (this.buf.length < HEADER + len) return;
      const p: Packet = {
        cmd,
        arg0: this.buf.readUInt32LE(4),
        arg1: this.buf.readUInt32LE(8),
        data: Buffer.from(this.buf.subarray(HEADER, HEADER + len)),
      };
      this.buf = this.buf.subarray(HEADER + len);
      if (this.waiter) {
        const w = this.waiter;
        this.waiter = null;
        w.resolve(p);
      } else this.queue.push(p);
    }
  }

  private fail(err: Error): void {
    if (this.failure) return;
    this.failure = err;
    if (this.waiter) {
      const w = this.waiter;
      this.waiter = null;
      w.reject(err);
    }
    this.close();
  }

  next(): Promise<Packet> {
    const p = this.queue.shift();
    if (p) return Promise.resolve(p);
    if (this.failure) return Promise.reject(this.failure);
    return new Promise((resolve, reject) => (this.waiter = { resolve, reject }));
  }

  send(cmd: number, arg0: number, arg1: number, data?: Buffer): void {
    if (!this.failure) this.sock.write(encode(cmd, arg0, arg1, data));
  }

  close(): void {
    clearTimeout(this.timer);
    this.sock.destroy();
  }
}

export interface AdbTarget {
  host: string;
  port: number;
}

const LOCAL_ID = 1;

async function open(target: AdbTarget, timeoutMs: number): Promise<Connection> {
  const sock = connect({ host: target.host, port: target.port });
  const conn = new Connection(sock, timeoutMs);
  conn.send(A_CNXN, VERSION, MAX_PAYLOAD, Buffer.from('host::\0'));
  for (;;) {
    const p = await conn.next();
    if (p.cmd === A_AUTH) {
      conn.close();
      throw new AdbError('auth');
    }
    if (p.cmd === A_CNXN) {
      conn.maxPayload = Math.max(1024, Math.min(p.arg1, MAX_PAYLOAD));
      return conn;
    }
  }
}

/** Opens a stream and returns the remote id (null: the device refused the service). */
async function openStream(conn: Connection, service: string): Promise<number> {
  conn.send(A_OPEN, LOCAL_ID, 0, Buffer.from(`${service}\0`));
  for (;;) {
    const p = await conn.next();
    if (p.cmd === A_OKAY && p.arg1 === LOCAL_ID) return p.arg0;
    if (p.cmd === A_CLSE) throw new AdbError('refused');
  }
}

/** Reads the stream until the device closes it, acknowledging every write. */
async function readAll(conn: Connection, remote: number, maxBytes: number): Promise<Buffer> {
  const parts: Buffer[] = [];
  let size = 0;
  for (;;) {
    const p = await conn.next();
    if (p.cmd === A_WRTE) {
      size += p.data.length;
      if (size > maxBytes) throw new AdbError('too_big');
      parts.push(p.data);
      conn.send(A_OKAY, LOCAL_ID, remote);
    } else if (p.cmd === A_CLSE) {
      conn.send(A_CLSE, LOCAL_ID, remote);
      return Buffer.concat(parts);
    }
  }
}

/** Writes and waits for the device to acknowledge (one write in flight, as adbd expects). */
async function write(conn: Connection, remote: number, data: Buffer): Promise<Packet[]> {
  const other: Packet[] = [];
  conn.send(A_WRTE, LOCAL_ID, remote, data);
  for (;;) {
    const p = await conn.next();
    if (p.cmd === A_OKAY) return other;
    if (p.cmd === A_CLSE) throw new AdbError('refused');
    if (p.cmd === A_WRTE) {
      other.push(p);
      conn.send(A_OKAY, LOCAL_ID, remote);
    }
  }
}

export interface AdbClient {
  /** Runs a fixed command with `exec:` (raw output, stdout only). */
  exec(cmd: string, opts?: { maxBytes?: number; timeoutMs?: number }): Promise<Buffer>;
  /** Pushes one file with mode 0644. */
  push(path: string, data: Buffer, opts?: { timeoutMs?: number }): Promise<void>;
}

export function adbClient(target: AdbTarget): AdbClient {
  return {
    async exec(cmd, opts = {}) {
      const conn = await open(target, opts.timeoutMs ?? 10_000);
      try {
        const remote = await openStream(conn, `exec:${cmd}`);
        return await readAll(conn, remote, opts.maxBytes ?? 1024 * 1024);
      } finally {
        conn.close();
      }
    },

    async push(path, data, opts = {}) {
      const conn = await open(target, opts.timeoutMs ?? 120_000);
      try {
        const remote = await openStream(conn, 'sync:');
        const spec = Buffer.from(`${path},${0o644}`);
        const head = (id: string, n: number): Buffer => {
          const b = Buffer.alloc(8);
          b.write(id, 0, 'ascii');
          b.writeUInt32LE(n, 4);
          return b;
        };
        // SEND <len> <path,mode>, then DATA chunks (max 64 KiB), then DONE <mtime>.
        const out: Buffer[] = [head('SEND', spec.length), spec];
        for (let i = 0; i < data.length; i += 64 * 1024) {
          const chunk = data.subarray(i, i + 64 * 1024);
          out.push(head('DATA', chunk.length), chunk);
        }
        out.push(head('DONE', Math.floor(Date.now() / 1000)));
        const stream = Buffer.concat(out);
        const replies: Buffer[] = [];
        for (let i = 0; i < stream.length; i += conn.maxPayload) {
          for (const p of await write(conn, remote, stream.subarray(i, i + conn.maxPayload))) {
            replies.push(p.data);
          }
        }
        // The answer: OKAY <0> or FAIL <len> <message>.
        while (Buffer.concat(replies).length < 8) {
          const p = await conn.next();
          if (p.cmd === A_WRTE) {
            replies.push(p.data);
            conn.send(A_OKAY, LOCAL_ID, remote);
          } else if (p.cmd === A_CLSE) break;
        }
        const reply = Buffer.concat(replies);
        if (reply.subarray(0, 4).toString('ascii') !== 'OKAY') {
          throw new AdbError('refused', 'push failed');
        }
        await write(conn, remote, head('QUIT', 0)).catch(() => []);
      } finally {
        conn.close();
      }
    },
  };
}

/** For tests (fake adbd). */
export const ADB = {
  A_SYNC,
  A_CNXN,
  A_OPEN,
  A_OKAY,
  A_CLSE,
  A_WRTE,
  A_AUTH,
  VERSION,
  encode,
};
