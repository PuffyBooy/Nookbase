/**
 * Widget board on the start page (design "Mix": home screen widgets on the desktop).
 * Widgets have a size (s = 1x1, w = 2x1, l = 2x2) in a four-column grid. Order, size and
 * visibility are a choice of this device (localStorage), like the theme and the look.
 */

export const WIDGET_IDS = [
  'games',
  'map',
  'rack',
  'alerts',
  'websites',
  'servers',
  'containers',
] as const;
export type WidgetId = (typeof WIDGET_IDS)[number];

export const WIDGET_SIZES = ['s', 'w', 'l'] as const;
export type WidgetSize = (typeof WIDGET_SIZES)[number];

export interface WidgetPlace {
  id: WidgetId;
  size: WidgetSize;
  hidden: boolean;
}

/**
 * Calm start (design round 2): games large plus four small numbers. Map and rack have
 * their own pages and can be shown here with "Edit layout".
 */
export const DEFAULT_WIDGETS: readonly WidgetPlace[] = [
  { id: 'games', size: 'l', hidden: false },
  { id: 'alerts', size: 's', hidden: false },
  { id: 'servers', size: 's', hidden: false },
  { id: 'containers', size: 's', hidden: false },
  { id: 'websites', size: 's', hidden: false },
  { id: 'map', size: 'l', hidden: true },
  { id: 'rack', size: 'w', hidden: true },
];

export const WIDGETS_KEY = 'hz-widgets';

const isId = (v: unknown): v is WidgetId => WIDGET_IDS.includes(v as WidgetId);
const isSize = (v: unknown): v is WidgetSize => WIDGET_SIZES.includes(v as WidgetSize);

/**
 * Stored layout, cleaned up: unknown or doubled entries are dropped, widgets that are
 * new since the layout was saved are added at the end with their default.
 */
export function parseWidgets(raw: string | null | undefined): WidgetPlace[] {
  let list: unknown;
  try {
    list = raw ? JSON.parse(raw) : null;
  } catch {
    list = null;
  }
  const out: WidgetPlace[] = [];
  if (Array.isArray(list)) {
    for (const e of list as unknown[]) {
      if (typeof e !== 'object' || e === null) continue;
      const { id, size, hidden } = e as Record<string, unknown>;
      if (!isId(id) || out.some((p) => p.id === id)) continue;
      const def = DEFAULT_WIDGETS.find((d) => d.id === id);
      out.push({
        id,
        size: isSize(size) ? size : (def?.size ?? 's'),
        hidden: hidden === true,
      });
    }
  }
  for (const d of DEFAULT_WIDGETS) if (!out.some((p) => p.id === d.id)) out.push({ ...d });
  return out;
}

/** Moves a widget one place up (-1) or down (+1). */
export function moveWidget(list: readonly WidgetPlace[], id: WidgetId, by: -1 | 1): WidgetPlace[] {
  const out = [...list];
  const i = out.findIndex((p) => p.id === id);
  const j = i + by;
  if (i < 0 || j < 0 || j >= out.length) return out;
  const a = out[i];
  const b = out[j];
  if (!a || !b) return out;
  out[i] = b;
  out[j] = a;
  return out;
}

/** Next size: small → wide → large → small. */
export function nextSize(size: WidgetSize): WidgetSize {
  return size === 's' ? 'w' : size === 'w' ? 'l' : 's';
}

export function updateWidget(
  list: readonly WidgetPlace[],
  id: WidgetId,
  change: Partial<Omit<WidgetPlace, 'id'>>,
): WidgetPlace[] {
  return list.map((p) => (p.id === id ? { ...p, ...change } : p));
}

export function loadWidgets(): WidgetPlace[] {
  try {
    return parseWidgets(window.localStorage.getItem(WIDGETS_KEY));
  } catch {
    return parseWidgets(null);
  }
}

export function saveWidgets(list: readonly WidgetPlace[]): void {
  try {
    window.localStorage.setItem(WIDGETS_KEY, JSON.stringify(list));
  } catch {
    // Private mode: the layout lasts for this page only.
  }
}

/** Greeting by the hour of the day (5–11 morning, 11–18 day, else evening). */
export function greetingOf(hour: number): 'morning' | 'day' | 'evening' {
  if (hour >= 5 && hour < 11) return 'morning';
  if (hour >= 11 && hour < 18) return 'day';
  return 'evening';
}
