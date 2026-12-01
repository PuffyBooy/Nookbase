import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactElement,
} from 'react';
import { Link, useSearchParams } from 'react-router';
import { Button, STATUS_LONG, STATUS_TAG, StatusDot, Tile } from '@hz/ui';
import { errorText } from '../../lib/errors.js';
import {
  EDGE_LABEL,
  KIND_LABEL,
  LAYOUT,
  centerOn,
  edgePath,
  fitView,
  layoutMap,
  mapSentence,
  neighbours,
  nodeAria,
  statusShape,
  useMap,
  zoomAt,
  type Box,
  type MapLayout,
  type MapNode,
  type MapResponse,
  type MapStatus,
  type View,
} from '../../lib/map.js';
import { forceTheme } from '../../lib/theme.js';
import { useModules } from '../../lib/useModules.js';
import { useT } from '../../i18n/dict.js';
import { mapDict } from './i18n.js';

const PAN_STEP = 60;
const ZOOM_STEP = 1.25;
const WALL_COL_W = 260;

function clip(s: string, max: number): string {
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

/** Status mark in SVG: same shapes as StatusDot (● ◆ ■ ○), drawn at (cx, cy). */
function Mark({ status, cx, cy }: { status: MapStatus; cx: number; cy: number }): ReactElement {
  const shape = statusShape(status);
  const cls = `app-map-mark app-map-mark-${status}`;
  if (shape === 'diamond') {
    return (
      <path
        className={cls}
        d={`M${cx} ${cy - 6} L${cx + 6} ${cy} L${cx} ${cy + 6} L${cx - 6} ${cy} Z`}
      />
    );
  }
  if (shape === 'square')
    return <rect className={cls} x={cx - 5} y={cy - 5} width={10} height={10} />;
  if (shape === 'ring')
    return <circle className={`${cls} app-map-mark-ring`} cx={cx} cy={cy} r={4.5} />;
  return <circle className={cls} cx={cx} cy={cy} r={5} />;
}

function NodeBox({
  node,
  box,
  selected,
  wall,
  onSelect,
  onFocusNode,
}: {
  node: MapNode;
  box: Box;
  selected: boolean;
  wall: boolean;
  onSelect: (id: string) => void;
  onFocusNode: (id: string) => void;
}): ReactElement {
  const small = box.h < 44;
  // Approximate glyph widths of the label font (13 px, wall 15 px) and the mono tag.
  const tagRoom = wall ? 64 : 56;
  const label = clip(node.label, Math.floor((box.w - 30 - tagRoom) / (wall ? 8.6 : 7.4)));
  const more = node.status === 'ok' ? node.sub : node.statusText;
  const second = !small && more ? clip(more, Math.floor((box.w - 40) / 6.6)) : null;
  const tag = STATUS_TAG[node.status];
  return (
    <g
      className={`app-map-node app-map-node-${node.kind} app-map-st-${node.status}${selected ? ' app-map-node-sel' : ''}`}
      transform={`translate(${box.x} ${box.y})`}
      role="button"
      tabIndex={0}
      aria-pressed={selected}
      data-node={node.id}
      onClick={() => onSelect(node.id)}
      onFocus={() => onFocusNode(node.id)}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          e.stopPropagation();
          onSelect(node.id);
        }
      }}
    >
      {/* SVG name source (also the hover tooltip): starts with the visible text. */}
      <title>{nodeAria(node, { label, tag, second }, STATUS_LONG[node.status])}</title>
      <rect className="app-map-box" width={box.w} height={box.h} rx={4} />
      <Mark status={node.status} cx={16} cy={small ? box.h / 2 : 20} />
      <text aria-hidden="true" className="app-map-label" x={30} y={small ? box.h / 2 + 4 : 24}>
        {label}
      </text>
      <text
        aria-hidden="true"
        className="app-map-tag"
        x={box.w - 10}
        y={small ? box.h / 2 + 4 : 24}
      >
        {tag}
      </text>
      {second ? (
        <text aria-hidden="true" className="app-map-sub" x={30} y={box.h - 10}>
          {second}
        </text>
      ) : null}
    </g>
  );
}

interface SceneProps {
  map: MapResponse;
  layout: MapLayout;
  selected: string | null;
  wall: boolean;
  onSelect: (id: string) => void;
  onFocusNode: (id: string) => void;
}

/**
 * Frames, edges and nodes. Memoised: panning and zooming only change the transform
 * of the group around it, so a big map does not re-render on every pointer move.
 */
const MapScene = memo(function MapScene({
  map,
  layout,
  selected,
  wall,
  onSelect,
  onFocusNode,
}: SceneProps): ReactElement {
  return (
    <>
      {layout.frames.map((f) => (
        <rect
          key={f.serverId}
          className="app-map-frame"
          x={f.x}
          y={f.y}
          width={f.w}
          height={f.h}
          rx={6}
        />
      ))}
      <g aria-hidden="true">
        {map.edges.map((e) => {
          const d = edgePath(e, layout);
          if (!d) return null;
          const hot = selected !== null && (e.from === selected || e.to === selected);
          return (
            <path
              key={e.id}
              className={`app-map-edge app-map-edge-${e.kind}${e.up ? '' : ' app-map-edge-down'}${hot ? ' app-map-edge-hot' : ''}`}
              d={d}
            />
          );
        })}
      </g>
      {map.nodes.map((n) => {
        const box = layout.boxes.get(n.id);
        return box ? (
          <NodeBox
            key={n.id}
            node={n}
            box={box}
            selected={n.id === selected}
            wall={wall}
            onSelect={onSelect}
            onFocusNode={onFocusNode}
          />
        ) : null;
      })}
    </>
  );
});

const noop = (): void => undefined;

/** The SVG map. Pure apart from the callbacks, so it renders in tests without a DOM. */
export function MapCanvas({
  map,
  layout,
  view,
  selected,
  wall = false,
  onSelect,
  onFocusNode = noop,
}: {
  map: MapResponse;
  layout: MapLayout;
  view: View;
  selected: string | null;
  wall?: boolean;
  onSelect: (id: string) => void;
  onFocusNode?: (id: string) => void;
}): ReactElement {
  const t = useT(mapDict);
  return (
    <svg className="app-map-svg" role="group" aria-label={t('svgLabel')} data-testid="map-svg">
      <g transform={`translate(${view.x} ${view.y}) scale(${view.k})`}>
        <MapScene
          map={map}
          layout={layout}
          selected={selected}
          wall={wall}
          onSelect={onSelect}
          onFocusNode={onFocusNode}
        />
      </g>
    </svg>
  );
}

/** List fallback: the same nodes as nested lists (servers with their children). */
export function MapList({
  map,
  selected,
  onSelect,
}: {
  map: MapResponse;
  selected: string | null;
  onSelect: (id: string) => void;
}): ReactElement {
  const t = useT(mapDict);
  const children = new Map<string, MapNode[]>();
  for (const n of map.nodes) {
    if (!n.parent) continue;
    const list = children.get(n.parent) ?? [];
    list.push(n);
    children.set(n.parent, list);
  }
  const item = (n: MapNode): ReactElement => {
    const sub = children.get(n.id);
    return (
      <li key={n.id}>
        <button
          type="button"
          className={`hz-row app-map-row${n.id === selected ? ' app-map-row-sel' : ''}`}
          aria-pressed={n.id === selected}
          onClick={() => onSelect(n.id)}
        >
          <StatusDot status={n.status} label={STATUS_TAG[n.status]} />
          <span className="hz-row-main">
            <span className="hz-row-name">{n.label}</span>
            <span className="hz-row-sub">
              {[KIND_LABEL[n.kind], n.statusText, n.sub].filter(Boolean).join(' · ')}
            </span>
          </span>
        </button>
        {sub ? <ul className="app-map-list">{sub.map(item)}</ul> : null}
      </li>
    );
  };
  return (
    <ul className="app-map-list app-map-list-root" aria-label={t('listLabel')}>
      {map.nodes.filter((n) => !n.parent).map(item)}
    </ul>
  );
}

export function MapDetails({
  map,
  id,
  onSelect,
  onClose,
}: {
  map: MapResponse;
  id: string;
  onSelect: (id: string) => void;
  onClose: () => void;
}): ReactElement | null {
  const t = useT(mapDict);
  const node = map.nodes.find((n) => n.id === id);
  if (!node) return null;
  const parent = node.parent ? map.nodes.find((n) => n.id === node.parent) : undefined;
  const kids = map.nodes.filter((n) => n.parent === node.id);
  const links = neighbours(map, node.id);
  const go = (n: MapNode): ReactElement => (
    <button type="button" className="hz-row app-map-row" onClick={() => onSelect(n.id)}>
      <StatusDot status={n.status} label={STATUS_TAG[n.status]} />
      <span className="hz-row-main">
        <span className="hz-row-name">{n.label}</span>
        <span className="hz-row-sub">{KIND_LABEL[n.kind]}</span>
      </span>
    </button>
  );
  return (
    <Tile
      className="app-map-details"
      title={node.label}
      status={node.status}
      statusLabel={STATUS_TAG[node.status]}
      actions={
        <Button variant="ghost" size="sm" onClick={onClose} aria-label={t('closeDetails')}>
          {t('close')}
        </Button>
      }
      footer={
        node.href ? (
          <Link className="hz-btn hz-btn-secondary hz-btn-sm" to={node.href}>
            {t('open', { kind: KIND_LABEL[node.kind] })}
          </Link>
        ) : null
      }
    >
      <section className="app-stack" data-testid="map-details">
        <dl className="app-kv">
          <dt>{t('kind')}</dt>
          <dd>{KIND_LABEL[node.kind]}</dd>
          <dt>{t('state')}</dt>
          <dd aria-live="polite">{node.statusText}</dd>
          {node.sub ? (
            <>
              <dt>{t('info')}</dt>
              <dd>{node.sub}</dd>
            </>
          ) : null}
          {parent ? (
            <>
              <dt>{t('on')}</dt>
              <dd>{parent.label}</dd>
            </>
          ) : null}
        </dl>
        {links.length > 0 ? (
          <>
            <h3 className="hz-label">{t('links')}</h3>
            <ul className="app-map-list">
              {links.map(({ edge, node: other }) => (
                <li key={edge.id}>
                  {go(other)}
                  <span className="app-map-edge-text">
                    {edge.label ?? EDGE_LABEL[edge.kind]} ·{' '}
                    {edge.up ? t('connected') : t('disconnected')}
                  </span>
                </li>
              ))}
            </ul>
          </>
        ) : null}
        {kids.length > 0 ? (
          <>
            <h3 className="hz-label">{t('onIt')}</h3>
            <ul className="app-map-list">
              {kids.map((k) => (
                <li key={k.id}>{go(k)}</li>
              ))}
            </ul>
          </>
        ) : null}
      </section>
    </Tile>
  );
}

/**
 * /map (M37): live map of all devices and connections. Own SVG layout (lib/map.ts),
 * zoom and pan with mouse, touch and keyboard, list fallback, details on click.
 * `?wand=1` is the wall variant: wall theme, no panel, larger text.
 */
export function MapPage(): ReactElement {
  const t = useT(mapDict);
  const modules = useModules();
  const q = useMap(modules.games);
  const [params, setParams] = useSearchParams();
  const wall = params.get('wand') === '1';
  const asList = params.get('ansicht') === 'liste';
  const [picked, setSelected] = useState<string | null>(null);
  const [view, setView] = useState<View>({ x: 0, y: 0, k: 1 });
  const [size, setSize] = useState({ w: 0, h: 0 });
  const viewport = useRef<HTMLDivElement | null>(null);
  const fitted = useRef(false);
  const drag = useRef<{ x: number; y: number; vx: number; vy: number } | null>(null);
  const pointers = useRef(new Map<number, { x: number; y: number }>());
  const pinch = useRef<number | null>(null);
  /** Set while a pointer presses a node: that focus is a click, not a Tab. */
  const pointerFocus = useRef(false);

  const map = q.data;
  const ready = map !== undefined;
  // A node that disappeared (deleted container) closes its panel.
  const selected = picked && map?.nodes.some((n) => n.id === picked) ? picked : null;
  // The wall view has larger text, so its boxes are wider.
  const layout = useMemo(
    () => (map ? layoutMap(map.nodes, wall ? WALL_COL_W : LAYOUT.colW) : null),
    [map, wall],
  );

  useEffect(() => {
    if (!wall) return;
    forceTheme('wall');
    return () => forceTheme(null);
  }, [wall]);

  useEffect(() => {
    const el = viewport.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => setSize({ w: el.clientWidth, h: el.clientHeight }));
    ro.observe(el);
    setSize({ w: el.clientWidth, h: el.clientHeight });
    const wheel = (e: WheelEvent) => {
      e.preventDefault();
      const r = el.getBoundingClientRect();
      const f = Math.exp(-e.deltaY * 0.0015);
      setView((v) => zoomAt(v, f, e.clientX - r.left, e.clientY - r.top));
    };
    el.addEventListener('wheel', wheel, { passive: false });
    return () => {
      ro.disconnect();
      el.removeEventListener('wheel', wheel);
    };
  }, [asList, ready]);

  useEffect(() => {
    if (!layout || fitted.current || size.w === 0) return;
    fitted.current = true;
    setView(fitView(layout, size.w, size.h));
  }, [layout, size]);

  const fit = () => layout && setView(fitView(layout, size.w, size.h));
  const refit = () => {
    fitted.current = false;
  };
  const zoom = (f: number) => setView((v) => zoomAt(v, f, size.w / 2, size.h / 2));
  // Latest layout and size for the stable callbacks of the memoised scene.
  const live = useRef({ layout, size, asList });
  useEffect(() => {
    live.current = { layout, size, asList };
  }, [layout, size, asList]);
  /**
   * The viewport clips with overflow: hidden, but the browser still scrolls it to
   * show a focused node. Pan and zoom live in `view` only, so undo that scroll
   * before the view is moved, or the node ends up off by the scroll offset.
   */
  const unscroll = useCallback(() => {
    const el = viewport.current;
    if (!el) return;
    el.scrollLeft = 0;
    el.scrollTop = 0;
  }, []);
  const select = useCallback(
    (id: string) => {
      setSelected(id);
      const { layout: l, size: sz, asList: list } = live.current;
      const b = l?.boxes.get(id);
      if (!b || sz.w === 0 || list) return;
      unscroll();
      setView((v) => centerOn(v, b, sz.w, sz.h));
    },
    [unscroll],
  );
  /** Tab onto a node outside the visible part: bring it into view. */
  const focusNode = useCallback(
    (id: string) => {
      // A click on a node at the edge focuses it on pointerdown. Moving the view now
      // would pull the node from under the pointer, the pointerup would land elsewhere
      // and the click (which selects and centres it) would be lost.
      if (pointerFocus.current) return;
      const { layout: l, size: sz } = live.current;
      const b = l?.boxes.get(id);
      if (!b || sz.w === 0) return;
      unscroll();
      setView((v) => {
        const x = v.x + b.x * v.k;
        const y = v.y + b.y * v.k;
        const inside = x >= 0 && y >= 0 && x + b.w * v.k <= sz.w && y + b.h * v.k <= sz.h;
        return inside ? v : centerOn(v, b, sz.w, sz.h);
      });
    },
    [unscroll],
  );
  const setMode = (list: boolean) => {
    const next = new URLSearchParams(params);
    if (list) next.set('ansicht', 'liste');
    else next.delete('ansicht');
    fitted.current = false;
    setParams(next, { replace: true });
  };

  const onKey = (e: KeyboardEvent<HTMLDivElement>) => {
    const pan: Record<string, [number, number]> = {
      ArrowLeft: [PAN_STEP, 0],
      ArrowRight: [-PAN_STEP, 0],
      ArrowUp: [0, PAN_STEP],
      ArrowDown: [0, -PAN_STEP],
    };
    const p = pan[e.key];
    if (p) {
      e.preventDefault();
      setView((v) => ({ ...v, x: v.x + p[0], y: v.y + p[1] }));
    } else if (e.key === '+' || e.key === '=') {
      e.preventDefault();
      zoom(ZOOM_STEP);
    } else if (e.key === '-') {
      e.preventDefault();
      zoom(1 / ZOOM_STEP);
    } else if (e.key === '0') {
      e.preventDefault();
      fit();
    } else if (e.key === 'Escape') {
      setSelected(null);
    }
  };

  if (q.isError && !map) {
    return (
      <div className="app-pad" role="alert">
        {t('loadFailed', { error: errorText(q.error) })}
      </div>
    );
  }
  if (!map || !layout) return <div className="app-pad">{t('loading')}</div>;

  const toolbar = (
    <div className="app-map-tools" role="toolbar" aria-label={t('toolbar')}>
      <span className="app-map-sentence">{mapSentence(map)}</span>
      {!asList ? (
        <>
          <Button
            size="sm"
            variant="ghost"
            onClick={() => zoom(ZOOM_STEP)}
            aria-label={t('zoomIn')}
          >
            +
          </Button>
          <Button
            size="sm"
            variant="ghost"
            onClick={() => zoom(1 / ZOOM_STEP)}
            aria-label={t('zoomOut')}
          >
            −
          </Button>
          <Button size="sm" variant="ghost" onClick={fit}>
            {t('fit')}
          </Button>
        </>
      ) : null}
      {!wall ? (
        <>
          <Button
            size="sm"
            variant={asList ? 'ghost' : 'secondary'}
            aria-pressed={!asList}
            onClick={() => setMode(false)}
          >
            {t('map')}
          </Button>
          <Button
            size="sm"
            variant={asList ? 'secondary' : 'ghost'}
            aria-pressed={asList}
            onClick={() => setMode(true)}
          >
            {t('list')}
          </Button>
          <Link className="hz-btn hz-btn-ghost hz-btn-sm" to="/map?wand=1" onClick={refit}>
            {t('wall')}
          </Link>
          <Link className="hz-btn hz-btn-ghost hz-btn-sm" to="/rack">
            {t('rack')}
          </Link>
        </>
      ) : (
        <Link className="hz-btn hz-btn-ghost hz-btn-sm" to="/map" onClick={refit}>
          {t('wallEnd')}
        </Link>
      )}
    </div>
  );

  return (
    <div className={`app-map${wall ? ' app-map-wall' : ''}`}>
      {toolbar}
      <div className="app-map-body">
        {asList ? (
          <div className="app-map-listwrap">
            <MapList map={map} selected={selected} onSelect={setSelected} />
          </div>
        ) : (
          <div
            ref={viewport}
            className="app-map-viewport"
            role="application"
            tabIndex={0}
            aria-label={t('viewport')}
            onKeyDown={onKey}
            onPointerDown={(e) => {
              const ps = pointers.current;
              // A tap on a node is a click; a second finger always starts a pinch.
              if (ps.size === 0 && (e.target as Element).closest('[data-node]')) {
                pointerFocus.current = true;
                return;
              }
              ps.set(e.pointerId, { x: e.clientX, y: e.clientY });
              e.currentTarget.setPointerCapture(e.pointerId);
              if (ps.size === 1) {
                drag.current = { x: e.clientX, y: e.clientY, vx: view.x, vy: view.y };
              } else if (ps.size === 2) {
                drag.current = null;
                const [a, b] = [...ps.values()];
                pinch.current = a && b ? Math.hypot(a.x - b.x, a.y - b.y) : null;
              }
            }}
            onPointerMove={(e) => {
              const ps = pointers.current;
              if (!ps.has(e.pointerId)) return;
              ps.set(e.pointerId, { x: e.clientX, y: e.clientY });
              const [a, b] = [...ps.values()];
              if (pinch.current !== null && a && b) {
                const dist = Math.hypot(a.x - b.x, a.y - b.y);
                const f = pinch.current > 0 ? dist / pinch.current : 1;
                pinch.current = dist;
                const r = e.currentTarget.getBoundingClientRect();
                const mx = (a.x + b.x) / 2 - r.left;
                const my = (a.y + b.y) / 2 - r.top;
                setView((v) => zoomAt(v, f, mx, my));
                return;
              }
              const d = drag.current;
              if (!d) return;
              setView((v) => ({ ...v, x: d.vx + e.clientX - d.x, y: d.vy + e.clientY - d.y }));
            }}
            onPointerUp={(e) => {
              pointerFocus.current = false;
              pointers.current.delete(e.pointerId);
              if (pointers.current.size < 2) pinch.current = null;
              drag.current = null;
            }}
            onPointerCancel={(e) => {
              pointerFocus.current = false;
              pointers.current.delete(e.pointerId);
              pinch.current = null;
              drag.current = null;
            }}
          >
            <MapCanvas
              map={map}
              layout={layout}
              view={view}
              selected={selected}
              wall={wall}
              onSelect={select}
              onFocusNode={focusNode}
            />
          </div>
        )}
        {selected && !wall ? (
          <MapDetails map={map} id={selected} onSelect={select} onClose={() => setSelected(null)} />
        ) : null}
      </div>
    </div>
  );
}
