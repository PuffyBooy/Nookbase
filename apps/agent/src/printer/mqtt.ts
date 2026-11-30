import { EventEmitter } from 'node:events';
import type { Duplex } from 'node:stream';

/**
 * Minimal MQTT 3.1.1 client for one Bambu printer: CONNECT with user/password,
 * SUBSCRIBE to one topic (QoS 0), PUBLISH QoS 0, PINGREQ keep-alive. Nothing
 * else is implemented on purpose (no QoS 1/2, no retained messages, no will).
 * Incoming packets are bounded (MQTT_MAX_PACKET), a broken packet closes the
 * connection. The password is only written into the CONNECT packet.
 */

export const MQTT_MAX_PACKET = 2 * 1024 * 1024;

const CONNECT = 1;
const CONNACK = 2;
const PUBLISH = 3;
const SUBSCRIBE = 8;
const SUBACK = 9;
const PINGREQ = 12;
const PINGRESP = 13;
const DISCONNECT = 14;

export class MqttError extends Error {
  constructor(readonly reason: 'auth' | 'protocol' | 'closed' | 'timeout') {
    super(`mqtt ${reason}`);
    this.name = 'MqttError';
  }
}

function encodeLength(n: number): Buffer {
  const out: number[] = [];
  let x = n;
  do {
    let b = x % 128;
    x = Math.floor(x / 128);
    if (x > 0) b |= 0x80;
    out.push(b);
  } while (x > 0);
  return Buffer.from(out);
}

function str(s: string): Buffer {
  const b = Buffer.from(s, 'utf8');
  const len = Buffer.alloc(2);
  len.writeUInt16BE(b.length);
  return Buffer.concat([len, b]);
}

export function packet(type: number, flags: number, body: Buffer): Buffer {
  return Buffer.concat([Buffer.from([(type << 4) | flags]), encodeLength(body.length), body]);
}

export function connectPacket(
  clientId: string,
  username: string,
  password: string,
  keepAliveS: number,
): Buffer {
  const ka = Buffer.alloc(2);
  ka.writeUInt16BE(keepAliveS);
  // MQTT, level 4, flags: username + password + clean session.
  const head = Buffer.concat([str('MQTT'), Buffer.from([4, 0xc2]), ka]);
  return packet(CONNECT, 0, Buffer.concat([head, str(clientId), str(username), str(password)]));
}

export function subscribePacket(id: number, topic: string): Buffer {
  const pid = Buffer.alloc(2);
  pid.writeUInt16BE(id);
  return packet(SUBSCRIBE, 2, Buffer.concat([pid, str(topic), Buffer.from([0])]));
}

export function publishPacket(topic: string, payload: Buffer): Buffer {
  return packet(PUBLISH, 0, Buffer.concat([str(topic), payload]));
}

export interface MqttPacket {
  type: number;
  flags: number;
  body: Buffer;
}

/** Incremental packet parser with a size cap. */
export class MqttParser {
  private buf: Buffer = Buffer.alloc(0);

  push(chunk: Buffer): MqttPacket[] {
    this.buf = this.buf.length === 0 ? chunk : Buffer.concat([this.buf, chunk]);
    const out: MqttPacket[] = [];
    for (;;) {
      if (this.buf.length < 2) break;
      let len = 0;
      let mult = 1;
      let i = 1;
      let complete = false;
      for (; i < 5 && i < this.buf.length; i++) {
        const b = this.buf[i] as number;
        len += (b & 0x7f) * mult;
        mult *= 128;
        if ((b & 0x80) === 0) {
          complete = true;
          break;
        }
      }
      if (!complete) {
        if (i >= 5) throw new MqttError('protocol');
        break;
      }
      if (len > MQTT_MAX_PACKET) throw new MqttError('protocol');
      const start = i + 1;
      if (this.buf.length < start + len) break;
      const first = this.buf[0] as number;
      out.push({
        type: first >> 4,
        flags: first & 0x0f,
        body: this.buf.subarray(start, start + len),
      });
      this.buf = this.buf.subarray(start + len);
    }
    if (this.buf.length > MQTT_MAX_PACKET + 5) throw new MqttError('protocol');
    return out;
  }
}

/** Topic and payload of a PUBLISH body (QoS 0 has no packet id). */
export function parsePublish(p: MqttPacket): { topic: string; payload: Buffer } {
  if (p.body.length < 2) throw new MqttError('protocol');
  const tlen = p.body.readUInt16BE(0);
  if (p.body.length < 2 + tlen) throw new MqttError('protocol');
  const topic = p.body.subarray(2, 2 + tlen).toString('utf8');
  const qos = (p.flags >> 1) & 3;
  const offset = 2 + tlen + (qos > 0 ? 2 : 0);
  return { topic, payload: p.body.subarray(offset) };
}

export interface MqttClientEvents {
  message: [topic: string, payload: Buffer];
  close: [err: MqttError];
}

export interface MqttConnectOptions {
  clientId: string;
  username: string;
  password: string;
  keepAliveS?: number;
  timeoutMs?: number;
}

/** One MQTT session on an already verified TLS socket. */
export class MqttClient extends EventEmitter<MqttClientEvents> {
  private readonly parser = new MqttParser();
  private pingTimer: NodeJS.Timeout | null = null;
  private lastIn = Date.now();
  private closed = false;
  private nextId = 1;
  private onConnack: ((code: number) => void) | null = null;

  constructor(private readonly socket: Duplex) {
    super();
    socket.on('data', (chunk: Buffer) => this.onData(chunk));
    socket.on('close', () => this.close(new MqttError('closed')));
    socket.on('error', () => this.close(new MqttError('closed')));
  }

  /** Sends CONNECT and waits for CONNACK; rejects with `auth` on a refused login. */
  connect(opts: MqttConnectOptions): Promise<void> {
    const keepAliveS = opts.keepAliveS ?? 30;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.onConnack = null;
        reject(new MqttError('timeout'));
        this.close(new MqttError('timeout'));
      }, opts.timeoutMs ?? 10_000);
      this.onConnack = (code) => {
        clearTimeout(timer);
        this.onConnack = null;
        if (code === 0) {
          this.startPing(keepAliveS);
          resolve();
        } else {
          const err = new MqttError(code === 4 || code === 5 ? 'auth' : 'protocol');
          reject(err);
          this.close(err);
        }
      };
      this.once('close', (err) => {
        clearTimeout(timer);
        if (this.onConnack) {
          this.onConnack = null;
          reject(err);
        }
      });
      this.socket.write(connectPacket(opts.clientId, opts.username, opts.password, keepAliveS));
    });
  }

  subscribe(topic: string): void {
    const id = this.nextId++;
    if (this.nextId > 0xffff) this.nextId = 1;
    this.socket.write(subscribePacket(id, topic));
  }

  publish(topic: string, payload: Record<string, unknown>): void {
    if (this.closed) throw new MqttError('closed');
    this.socket.write(publishPacket(topic, Buffer.from(JSON.stringify(payload), 'utf8')));
  }

  end(): void {
    if (!this.closed) {
      try {
        this.socket.write(packet(DISCONNECT, 0, Buffer.alloc(0)));
      } catch {
        // socket already gone
      }
    }
    this.close(new MqttError('closed'));
  }

  get isClosed(): boolean {
    return this.closed;
  }

  private startPing(keepAliveS: number): void {
    const everyMs = Math.max(1, keepAliveS) * 1000;
    this.pingTimer = setInterval(() => {
      if (Date.now() - this.lastIn > everyMs * 2) {
        this.close(new MqttError('timeout'));
        return;
      }
      this.socket.write(packet(PINGREQ, 0, Buffer.alloc(0)));
    }, everyMs);
    this.pingTimer.unref();
  }

  private onData(chunk: Buffer): void {
    this.lastIn = Date.now();
    let packets: MqttPacket[];
    try {
      packets = this.parser.push(chunk);
    } catch (err) {
      this.close(err instanceof MqttError ? err : new MqttError('protocol'));
      return;
    }
    for (const p of packets) {
      switch (p.type) {
        case CONNACK:
          if (p.body.length >= 2) this.onConnack?.(p.body[1] as number);
          break;
        case PUBLISH:
          try {
            const m = parsePublish(p);
            this.emit('message', m.topic, m.payload);
          } catch {
            this.close(new MqttError('protocol'));
            return;
          }
          break;
        case SUBACK:
        case PINGRESP:
          break;
        default:
          break;
      }
    }
  }

  private close(err: MqttError): void {
    if (this.closed) return;
    this.closed = true;
    if (this.pingTimer) clearInterval(this.pingTimer);
    this.socket.destroy();
    this.emit('close', err);
  }
}
