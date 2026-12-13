import type { DemoSnapshot } from './types.js';

/**
 * Static live demo (VITE_HZ_STATIC_DEMO=1 builds only, docs/DEMO.md). There is no core:
 * `fetch('/api/…')` and the live socket are answered from a recording of a demo core
 * (scripts/demo-site/capture.ts). Reading works; every change is refused with 403, so
 * the demo can never act on anything. Normal builds never load this file.
 */

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;
const READ_ONLY = {
  error: 'forbidden',
  message: 'This is a read-only demo with sample data. Install Nookbase to try this.',
};

/** Moves every ISO timestamp by `shift` ms, so "2 min ago" stays "2 min ago". */
export function shiftTimes(value: unknown, shift: number): unknown {
  if (typeof value === 'string') {
    return ISO.test(value) ? new Date(Date.parse(value) + shift).toISOString() : value;
  }
  if (Array.isArray(value)) return value.map((v) => shiftTimes(v, shift));
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[k] = shiftTimes(v, shift);
    return out;
  }
  return value;
}

/** The recorded answer for a GET: exact path and query first, then the path alone. */
export function lookup(
  snapshot: DemoSnapshot,
  pathAndQuery: string,
): { status: number; body: unknown } | undefined {
  const exact = snapshot.responses[pathAndQuery];
  if (exact) return exact;
  const path = pathAndQuery.split('?')[0] ?? pathAndQuery;
  const byPath = snapshot.responses[path];
  if (byPath) return byPath;
  return Object.entries(snapshot.responses).find(([k]) => k.split('?')[0] === path)?.[1];
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

export function demoFetch(snapshot: DemoSnapshot, shift: () => number) {
  return async (path: string, method: string): Promise<Response> => {
    await new Promise((r) => setTimeout(r, 60));
    if (method !== 'GET') return json(403, READ_ONLY);
    const hit = lookup(snapshot, path);
    if (!hit) return json(404, { error: 'not_found' });
    return json(hit.status, shiftTimes(hit.body, shift()));
  };
}

interface Frame {
  type: string;
  topic?: string;
}

/**
 * Stands in for the live socket: answers each subscribe with the recorded snapshot of the
 * topic and replays the recorded updates in a loop, so the numbers keep moving.
 */
function fakeSocketClass(snapshot: DemoSnapshot, shift: () => number) {
  return class DemoSocket extends EventTarget {
    static readonly CONNECTING = 0;
    static readonly OPEN = 1;
    static readonly CLOSING = 2;
    static readonly CLOSED = 3;
    readyState = 0;
    onopen: ((e: Event) => void) | null = null;
    onmessage: ((e: MessageEvent) => void) | null = null;
    onclose: ((e: CloseEvent) => void) | null = null;
    onerror: ((e: Event) => void) | null = null;
    private readonly topics = new Set<string>();
    private timer: ReturnType<typeof setInterval> | undefined;
    private next = 0;
    private readonly opening: ReturnType<typeof setTimeout>;

    constructor(readonly url: string) {
      super();
      this.opening = setTimeout(() => {
        this.readyState = 1;
        const e = new Event('open');
        this.onopen?.(e);
        this.dispatchEvent(e);
        this.timer = setInterval(() => this.replay(), 3000);
      }, 50);
    }

    private emit(msg: unknown): void {
      if (this.readyState !== 1) return;
      const e = new MessageEvent('message', { data: JSON.stringify(shiftTimes(msg, shift())) });
      this.onmessage?.(e);
      this.dispatchEvent(e);
    }

    private replay(): void {
      const updates = snapshot.live.updates as Frame[];
      for (let i = 0; i < updates.length; i++) {
        const u = updates[(this.next + i) % updates.length];
        if (u?.topic && this.topics.has(u.topic)) {
          this.next = (this.next + i + 1) % updates.length;
          this.emit(u);
          return;
        }
      }
    }

    send(raw: string): void {
      const msg = JSON.parse(raw) as { type: string; topics?: string[] };
      if (msg.type === 'ping') this.emit({ type: 'pong' });
      for (const topic of msg.topics ?? []) {
        if (msg.type === 'unsubscribe') {
          this.topics.delete(topic);
          continue;
        }
        this.topics.add(topic);
        const data = snapshot.live.snapshots[topic];
        if (data !== undefined) {
          setTimeout(() => this.emit({ type: 'snapshot', topic, data }), 30);
        }
      }
    }

    close(): void {
      if (this.readyState === 3) return;
      this.readyState = 3;
      clearTimeout(this.opening);
      clearInterval(this.timer);
      const e = new CloseEvent('close', { code: 1000 });
      this.onclose?.(e);
      this.dispatchEvent(e);
    }
  };
}

/** A note pinned to the bottom of the window: what this is, and where to get the real thing. */
function banner(): void {
  const bar = document.createElement('div');
  bar.className = 'hz-demo-banner';
  bar.setAttribute('role', 'note');
  bar.append('Live demo with sample data. Nothing here is real and changes are not saved. ');
  const link = document.createElement('a');
  link.href = 'https://github.com/PuffyBooy/Nookbase';
  link.textContent = 'Get Nookbase on GitHub';
  bar.append(link);
  document.body.prepend(bar);
}

export async function installStaticDemo(): Promise<void> {
  const base = import.meta.env.BASE_URL;
  const res = await fetch(`${base}demo-snapshot.json`, { cache: 'no-store' });
  if (!res.ok) throw new Error(`demo data missing (${res.status})`);
  const snapshot = (await res.json()) as DemoSnapshot;
  const capturedAt = Date.parse(snapshot.capturedAt);
  const shift = (): number => Date.now() - capturedAt;
  const answer = demoFetch(snapshot, shift);
  const realFetch = window.fetch.bind(window);

  window.fetch = (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = new URL(input instanceof Request ? input.url : String(input), location.href);
    if (url.origin === location.origin && url.pathname.startsWith('/api/')) {
      const method = (init?.method ?? (input instanceof Request ? input.method : 'GET'))
        .toUpperCase()
        .trim();
      return answer(url.pathname + url.search, method);
    }
    return realFetch(input, init);
  };
  window.WebSocket = fakeSocketClass(snapshot, shift) as unknown as typeof WebSocket;
  banner();
}
