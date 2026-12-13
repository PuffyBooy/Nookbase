import { createServer, type Server, type Socket } from 'node:net';
import { ADB } from '../src/door/adb.js';

/**
 * Fake adbd (TCP): answers CNXN, runs `exec:` streams through `handler` and takes
 * `sync:` pushes. Records every command and every pushed file.
 */
export class FakeAdbd {
  readonly commands: string[] = [];
  readonly pushes: { path: string; size: number }[] = [];
  /** Answer AUTH instead of CNXN (a device with ro.adb.secure=1). */
  requireAuth = false;
  handler: (cmd: string) => Buffer | string = () => '';
  private server: Server | null = null;
  port = 0;

  async start(): Promise<void> {
    this.server = createServer((sock) => this.serve(sock));
    await new Promise<void>((r) => this.server?.listen(0, '127.0.0.1', r));
    const addr = this.server.address();
    this.port = typeof addr === 'object' && addr ? addr.port : 0;
  }

  async stop(): Promise<void> {
    await new Promise<void>((r) => (this.server ? this.server.close(() => r()) : r()));
  }

  private serve(sock: Socket): void {
    let buf = Buffer.alloc(0);
    let sync: { remote: number; data: Buffer } | null = null;
    const send = (cmd: number, a0: number, a1: number, data?: Buffer): void => {
      sock.write(ADB.encode(cmd, a0, a1, data));
    };
    sock.on('error', () => undefined);
    sock.on('data', (d: Buffer) => {
      buf = Buffer.concat([buf, d]);
      while (buf.length >= 24) {
        const len = buf.readUInt32LE(12);
        if (buf.length < 24 + len) return;
        const cmd = buf.readUInt32LE(0);
        const a0 = buf.readUInt32LE(4);
        const data = Buffer.from(buf.subarray(24, 24 + len));
        buf = buf.subarray(24 + len);
        if (cmd === ADB.A_CNXN) {
          if (this.requireAuth) send(ADB.A_AUTH, 1, 0, Buffer.alloc(20, 1));
          else send(ADB.A_CNXN, ADB.VERSION, 4096, Buffer.from('device::\0'));
        } else if (cmd === ADB.A_OPEN) {
          const service = data.toString('utf8').replace(/\0$/, '');
          const remote = 77;
          send(ADB.A_OKAY, remote, a0);
          if (service === 'sync:') {
            sync = { remote, data: Buffer.alloc(0) };
          } else if (service.startsWith('exec:')) {
            const c = service.slice(5);
            this.commands.push(c);
            const out = this.handler(c);
            const b = typeof out === 'string' ? Buffer.from(out) : out;
            for (let i = 0; i < b.length; i += 4096) {
              send(ADB.A_WRTE, remote, a0, b.subarray(i, i + 4096));
            }
            send(ADB.A_CLSE, remote, a0);
          } else send(ADB.A_CLSE, 0, a0);
        } else if (cmd === ADB.A_WRTE && sync) {
          send(ADB.A_OKAY, sync.remote, a0);
          sync.data = Buffer.concat([sync.data, data]);
          this.syncStep(
            sync,
            (b) => send(ADB.A_WRTE, sync?.remote ?? 0, a0, b),
            () => {
              send(ADB.A_CLSE, sync?.remote ?? 0, a0);
              sync = null;
            },
          );
        }
      }
    });
  }

  /** Parses SEND/DATA/DONE; answers OKAY after DONE, closes after QUIT. */
  private syncStep(s: { data: Buffer }, reply: (b: Buffer) => void, close: () => void): void {
    const d = s.data;
    if (d.length >= 4 && d.subarray(0, 4).toString() === 'QUIT') {
      close();
      return;
    }
    if (d.length < 8 || d.subarray(0, 4).toString() !== 'SEND') return;
    const specLen = d.readUInt32LE(4);
    const spec = d.subarray(8, 8 + specLen).toString();
    let off = 8 + specLen;
    let size = 0;
    while (off + 8 <= d.length) {
      const id = d.subarray(off, off + 4).toString();
      const n = d.readUInt32LE(off + 4);
      if (id === 'DATA') {
        if (off + 8 + n > d.length) return;
        size += n;
        off += 8 + n;
      } else if (id === 'DONE') {
        this.pushes.push({ path: spec.split(',')[0] ?? '', size });
        s.data = d.subarray(off + 8);
        const ok = Buffer.alloc(8);
        ok.write('OKAY', 0, 'ascii');
        reply(ok);
        return;
      } else return;
    }
  }
}

/** A tiny valid PNG header (width x height), enough for pngSize(). */
export function fakePng(width: number, height: number): Buffer {
  const b = Buffer.alloc(40);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b, 0);
  b.writeUInt32BE(13, 8);
  b.write('IHDR', 12, 'ascii');
  b.writeUInt32BE(width, 16);
  b.writeUInt32BE(height, 20);
  return b;
}

/** A UI dump with one button per entry. */
export function uiDump(
  nodes: { text?: string; desc?: string; id?: string; bounds: string }[],
): string {
  const esc = (s: string): string =>
    s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
  return `<?xml version='1.0' encoding='UTF-8' standalone='yes' ?><hierarchy rotation="0"><node index="0" text="" resource-id="" class="android.widget.FrameLayout" content-desc="" enabled="true" bounds="[0,0][720,1280]">${nodes
    .map(
      (n, i) =>
        `<node index="${i}" text="${esc(n.text ?? '')}" resource-id="${esc(n.id ?? '')}" class="android.widget.Button" content-desc="${esc(n.desc ?? '')}" enabled="true" bounds="${n.bounds}" />`,
    )
    .join('')}</node></hierarchy>`;
}

/** `dumpsys notification --noredact` with the given (pkg, key, time) records. */
export function notificationDump(records: { pkg: string; id: number; time: number }[]): string {
  const list = records
    .map(
      (r) =>
        `    NotificationRecord(0x0abc${r.id}: pkg=${r.pkg} user=UserHandle{0} id=${r.id} tag=null importance=4 key=0|${r.pkg}|${r.id}|null|10123: Notification(channel=calls pri=2))\n      uid=10123 userId=0\n      mUpdateTimeMs=${r.time}\n`,
    )
    .join('');
  return `Current Notification Manager state:\n  Notification List:\n${list}\n  Snoozed notifications:\n  Archive (1 notifications):\n    NotificationRecord(0x0old: pkg=${records[0]?.pkg ?? 'x.y'} key=0|old|9|null|1: Notification())\n      mUpdateTimeMs=1\n`;
}
