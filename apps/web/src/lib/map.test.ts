import { describe, expect, it } from 'vitest';
import type { MapNode, MapResponse } from '@hz/shared';
import {
  centerOn,
  clampZoom,
  edgePath,
  fitView,
  layoutMap,
  liveSignature,
  mapSentence,
  neighbours,
  statusShape,
  zoomAt,
  ZOOM_FIT_MIN,
  ZOOM_MAX,
  ZOOM_MIN,
  type View,
} from './map.js';

function node(id: string, over: Partial<MapNode> = {}): MapNode {
  return {
    id,
    kind: 'server',
    label: id.split(':')[1] ?? id,
    sub: null,
    status: 'ok',
    statusText: 'Läuft',
    parent: null,
    href: null,
    ...over,
  };
}

export const MAP: MapResponse = {
  generatedAt: '2026-11-29T12:00:00.000Z',
  nodes: [
    node('core:zentrale', { kind: 'core', label: 'Zentrale' }),
    node('server:home', { label: 'heimserver', href: '/servers/home' }),
    node('server:cloud', {
      kind: 'cloud',
      label: 'oracle-a1',
      status: 'crit',
      statusText: 'Offline',
    }),
    node('game:mc', { kind: 'game', label: 'minecraft', parent: 'server:home' }),
    node('stack:home.nc', {
      kind: 'stack',
      label: 'nextcloud',
      parent: 'server:home',
      status: 'warn',
    }),
    node('container:c1', { kind: 'container', label: 'nc-db', parent: 'stack:home.nc' }),
    node('container:c2', {
      kind: 'container',
      label: 'nc-app',
      parent: 'stack:home.nc',
      status: 'off',
    }),
    node('ingress:cloud', { kind: 'ingress', label: 'Relay-Eingang', parent: 'server:cloud' }),
    node('integration:fritzbox', { kind: 'integration', label: 'FRITZ!Box' }),
    node('check:web', { kind: 'check', label: 'example.at' }),
  ],
  edges: [
    {
      id: 't1',
      from: 'server:home',
      to: 'core:zentrale',
      kind: 'tailscale',
      up: true,
      label: 'Tailscale',
    },
    {
      id: 't2',
      from: 'server:cloud',
      to: 'core:zentrale',
      kind: 'tailscale',
      up: false,
      label: null,
    },
    { id: 'r1', from: 'ingress:cloud', to: 'game:mc', kind: 'relay', up: true, label: 'Relay' },
    {
      id: 'i1',
      from: 'core:zentrale',
      to: 'integration:fritzbox',
      kind: 'integration',
      up: true,
      label: null,
    },
  ],
};

function boxOf(l: ReturnType<typeof layoutMap>, id: string) {
  const b = l.boxes.get(id);
  if (!b) throw new Error(`no box for ${id}`);
  return b;
}

function overlaps(a: { x: number; y: number; w: number; h: number }, b: typeof a): boolean {
  return a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
}

describe('layoutMap', () => {
  it('is deterministic and places every node without overlap', () => {
    const a = layoutMap(MAP.nodes);
    const b = layoutMap(MAP.nodes);
    expect([...a.boxes]).toEqual([...b.boxes]);
    expect(a.boxes.size).toBe(MAP.nodes.length);
    const list = [...a.boxes.values()];
    list.forEach((p, i) => {
      list.forEach((q, j) => {
        if (j > i) expect(overlaps(p, q), `${i}/${j}`).toBe(false);
      });
    });
    for (const box of list) {
      expect(box.x).toBeGreaterThanOrEqual(0);
      expect(box.x + box.w).toBeLessThanOrEqual(a.width);
      expect(box.y + box.h).toBeLessThanOrEqual(a.height);
    }
  });

  it('puts services on top, the core in the middle and children below their server', () => {
    const l = layoutMap(MAP.nodes);
    const y = (id: string) => boxOf(l, id).y;
    expect(y('integration:fritzbox')).toBeLessThan(y('core:zentrale'));
    expect(y('core:zentrale')).toBeLessThan(y('server:home'));
    expect(y('server:home')).toBeLessThan(y('game:mc'));
    expect(y('game:mc')).toBeLessThan(y('stack:home.nc'));
    expect(y('stack:home.nc')).toBeLessThan(y('container:c1'));
    // Containers are indented under their stack, in the column of their server.
    const home = boxOf(l, 'server:home');
    const c1 = boxOf(l, 'container:c1');
    expect(c1.x).toBeGreaterThan(home.x);
    expect(c1.x + c1.w).toBe(home.x + home.w);
    expect(l.frames.map((f) => f.serverId)).toEqual(['server:home', 'server:cloud']);
  });

  it('draws edges between boxes and skips unknown ends', () => {
    const l = layoutMap(MAP.nodes);
    for (const e of MAP.edges) expect(edgePath(e, l)).toMatch(/^M[\d.-]+ [\d.-]+ C/);
    const [first] = MAP.edges;
    if (!first) throw new Error('no edge');
    expect(edgePath({ ...first, to: 'server:gone' }, l)).toBeNull();
  });
});

describe('view', () => {
  it('fits, zooms around a point and clamps', () => {
    const l = layoutMap(MAP.nodes);
    const v = fitView(l, 400, 300);
    expect(v.k).toBeLessThanOrEqual(1);
    expect(l.width * v.k).toBeLessThanOrEqual(400 + 0.001);
    const z = zoomAt({ x: 0, y: 0, k: 1 }, 2, 100, 100);
    expect(z).toEqual({ k: 2, x: -100, y: -100 });
    expect(clampZoom(100)).toBe(ZOOM_MAX);
    expect(clampZoom(0)).toBe(ZOOM_MIN);
    const c = centerOn({ x: 0, y: 0, k: 1 }, { x: 100, y: 100, w: 20, h: 20 }, 200, 200);
    expect(c).toEqual({ k: 1, x: -10, y: -10 });
  });
});

describe('fit with many servers', () => {
  const W = 1000;
  const H = 640;
  const onScreen = (v: View, b: { x: number; y: number; w: number; h: number }): boolean =>
    v.x + b.x * v.k >= -0.001 &&
    v.y + b.y * v.k >= -0.001 &&
    v.x + (b.x + b.w) * v.k <= W + 0.001 &&
    v.y + (b.y + b.h) * v.k <= H + 0.001;
  const many = (servers: number, containersEach: number): MapNode[] => {
    const out: MapNode[] = [node('core:zentrale', { kind: 'core', label: 'Zentrale' })];
    for (let i = 0; i < servers; i++) {
      out.push(node(`server:s${i}`));
      for (let c = 0; c < containersEach; c++) {
        out.push(node(`container:s${i}c${c}`, { kind: 'container', parent: `server:s${i}` }));
      }
    }
    return out;
  };

  it('puts every server box of 30 servers on screen, under ZOOM_MIN if needed', () => {
    const nodes = many(30, 2);
    const l = layoutMap(nodes);
    const v = fitView(l, W, H);
    expect(v.k).toBeLessThan(ZOOM_MIN);
    expect(v.k).toBeGreaterThanOrEqual(ZOOM_FIT_MIN);
    for (const n of nodes) {
      const b = l.boxes.get(n.id);
      if (!b) throw new Error(`no box for ${n.id}`);
      expect(onScreen(v, b), n.id).toBe(true);
    }
  });

  it('long columns run on below, the server row and the core stay on screen', () => {
    const nodes = many(6, 80);
    const l = layoutMap(nodes);
    const v = fitView(l, W, H);
    expect(v.k).toBe(ZOOM_MIN);
    for (const n of nodes.filter((x) => x.kind !== 'container')) {
      const b = l.boxes.get(n.id);
      if (!b) throw new Error(`no box for ${n.id}`);
      expect(onScreen(v, b), n.id).toBe(true);
    }
  });

  it('zooming out stops at a fit below ZOOM_MIN, zooming in works', () => {
    const v = { x: 0, y: 0, k: 0.1 };
    expect(zoomAt(v, 0.5, 0, 0).k).toBe(0.1);
    expect(zoomAt(v, 2, 0, 0).k).toBeCloseTo(0.2);
    expect(zoomAt({ x: 0, y: 0, k: 0.3 }, 0.5, 0, 0).k).toBe(ZOOM_MIN);
  });
});

describe('texts', () => {
  it('sentence names problems first', () => {
    expect(mapSentence(MAP)).toBe('1 Gerät ausgefallen');
    const calm: MapResponse = {
      ...MAP,
      nodes: MAP.nodes.map((n) => ({ ...n, status: 'ok' as const })),
      edges: MAP.edges.map((e) => ({ ...e, up: true })),
    };
    expect(mapSentence(calm)).toBe('Alles verbunden.');
  });

  it('every status has its own shape', () => {
    expect(new Set(['ok', 'warn', 'crit', 'off'].map((s) => statusShape(s as 'ok')))).toEqual(
      new Set(['circle', 'diamond', 'square', 'ring']),
    );
  });

  it('neighbours lists both directions', () => {
    const n = neighbours(MAP, 'core:zentrale').map((x) => x.node.id);
    expect(n).toEqual(['server:home', 'server:cloud', 'integration:fritzbox']);
  });
});

describe('liveSignature', () => {
  it('ignores metrics, sees status, connection and counts', () => {
    const a = [{ id: 's1', status: 'ok', connected: true, cpu: 3, containersRunning: 2 }];
    expect(liveSignature([{ ...a[0], cpu: 90 }])).toBe(liveSignature(a));
    expect(liveSignature([{ ...a[0], connected: false }])).not.toBe(liveSignature(a));
    expect(liveSignature([{ ...a[0], containersRunning: 1 }])).not.toBe(liveSignature(a));
    expect(liveSignature([...a, { id: 's2' }])).not.toBe(liveSignature(a));
    expect(liveSignature(null)).toBe('');
  });
});
