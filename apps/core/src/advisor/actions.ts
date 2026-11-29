import type { FastifyInstance, FastifyRequest } from 'fastify';
import {
  SUGGESTION_ACTIONS,
  errorResponseSchema,
  parseSuggestionAction,
  type Suggestion,
  type SuggestionAction,
  type SuggestionActionType,
  type SuggestionPreview,
} from '@hz/shared';
import { HttpError } from '../http/errors.js';

const nf = new Intl.NumberFormat('de-AT', { maximumFractionDigits: 2 });
const dateTime = new Intl.DateTimeFormat('de-AT', {
  dateStyle: 'short',
  timeStyle: 'short',
  timeZone: 'Europe/Vienna',
});

/** What the preview needs to show "vorher → nachher". */
export interface ActionLookups {
  container(id: string): { name: string; serverId: string; cpuLimit: number | null } | null;
  server(id: string): { name: string; updates: number | null; rebootRequired: boolean } | null;
  game(id: string): {
    name: string;
    serverName: string;
    memory: string | null;
    autoStopMinutes: number;
  } | null;
  /** A stored stack revision (M24 Docker schnell wechseln). */
  stackRevision(
    serverId: string,
    project: string,
    revisionId: string,
  ): { createdAt: number; images: string[] } | null;
  /** The images of a stack's newest revision; null when none is stored. */
  stackImages(serverId: string, project: string): string[] | null;
  /** A setting of the game's template; null when the template has no such setting. */
  gameSetting(gameId: string, key: string): { label: string; stepUp: boolean } | null;
}

interface Built {
  type: SuggestionActionType;
  method: 'POST' | 'PUT';
  path: string;
  body: unknown;
  stepUp: boolean;
  confirmName: boolean;
  label: string;
}

/**
 * Builds the request of an action from the fixed list only. The params are
 * parsed again (a stored or AI-made action is never trusted), so an unknown
 * type or a value outside the schema never reaches a route.
 */
export function buildAction(action: SuggestionAction): Built {
  const parsed = parseSuggestionAction(action);
  if (!parsed) throw new HttpError(409, 'conflict', undefined, 'Aktion nicht erlaubt.');
  const def = SUGGESTION_ACTIONS[parsed.type];
  // Each entry's path/body take that entry's params; parsed.params was checked against it.
  const p = parsed.params as never;
  return {
    type: parsed.type,
    method: def.method,
    path: (def.path as (x: never) => string)(p),
    body: (def.body as (x: never) => unknown)(p),
    stepUp: def.stepUp,
    confirmName: def.confirmName,
    label: def.label,
  };
}

function str(v: unknown): string {
  return typeof v === 'string' ? v : typeof v === 'number' ? String(v) : '';
}

export function previewOf(s: Suggestion, look: ActionLookups): SuggestionPreview {
  if (!s.action) throw new HttpError(409, 'conflict', undefined, 'Vorschlag ohne Aktion.');
  const b = buildAction(s.action);
  const p = s.action.params;
  const changes: SuggestionPreview['changes'] = [];
  let confirmName: string | null = null;
  let stepUp = b.stepUp;
  switch (b.type) {
    case 'container.setCpuLimit': {
      const c = look.container(str(p.containerId));
      if (!c) throw new HttpError(404, 'not_found');
      changes.push({
        field: `${c.name}: CPU-Limit`,
        before: c.cpuLimit === null ? 'kein Limit' : `${nf.format(c.cpuLimit)} CPU`,
        after: `${nf.format(Number(p.cpus))} CPU`,
      });
      break;
    }
    case 'container.restart':
    case 'container.update': {
      const c = look.container(str(p.containerId));
      if (!c) throw new HttpError(404, 'not_found');
      changes.push({
        field: c.name,
        before: 'läuft',
        after:
          b.type === 'container.restart' ? 'neu gestartet' : 'mit aktuellem Image neu erstellt',
      });
      break;
    }
    case 'update.applyNow': {
      const sv = look.server(str(p.serverId));
      if (!sv) throw new HttpError(404, 'not_found');
      changes.push({
        field: `${sv.name}: Systemupdates`,
        before: sv.updates === null ? 'unbekannt' : `${sv.updates} offen`,
        after: 'installiert',
      });
      break;
    }
    case 'server.reboot': {
      const sv = look.server(str(p.serverId));
      if (!sv) throw new HttpError(404, 'not_found');
      changes.push({
        field: sv.name,
        before: sv.rebootRequired ? 'Neustart nötig' : 'läuft',
        after: 'neu gestartet (ca. 1–3 Min offline)',
      });
      confirmName = sv.name;
      break;
    }
    case 'cleanup.run': {
      const sv = look.server(str(p.serverId));
      if (!sv) throw new HttpError(404, 'not_found');
      const items = Array.isArray(p.items) ? p.items.map(str) : [];
      changes.push({ field: `${sv.name}: Aufräumen`, before: 'belegt', after: items.join(', ') });
      break;
    }
    case 'game.setRam': {
      const g = look.game(str(p.gameId));
      if (!g) throw new HttpError(404, 'not_found');
      if (g.memory === null) {
        throw new HttpError(409, 'conflict', undefined, 'Diese Vorlage hat keine RAM-Einstellung.');
      }
      changes.push({ field: `${g.name}: RAM`, before: g.memory, after: str(p.memory) });
      break;
    }
    case 'game.setSleep': {
      const g = look.game(str(p.gameId));
      if (!g) throw new HttpError(404, 'not_found');
      const fmt = (m: number) => (m === 0 ? 'aus' : `nach ${m} Min ohne Spieler`);
      changes.push({
        field: `${g.name}: Schlafmodus`,
        before: fmt(g.autoStopMinutes),
        after: fmt(Number(p.autoStopMinutes)),
      });
      break;
    }
    case 'game.backup': {
      const g = look.game(str(p.gameId));
      if (!g) throw new HttpError(404, 'not_found');
      changes.push({ field: g.name, before: 'kein aktuelles Backup', after: 'Backup jetzt' });
      break;
    }
    case 'game.installMod': {
      const g = look.game(str(p.gameId));
      if (!g) throw new HttpError(404, 'not_found');
      changes.push({
        field: `${g.name}: Mods`,
        before: 'nicht installiert',
        after: `${str(p.title)} (wirkt nach dem nächsten Neustart)`,
      });
      break;
    }
    case 'game.setSetting': {
      const g = look.game(str(p.gameId));
      if (!g) throw new HttpError(404, 'not_found');
      const def = look.gameSetting(str(p.gameId), str(p.key));
      if (!def) throw new HttpError(409, 'conflict', undefined, 'Diese Einstellung gibt es nicht.');
      const v = p.value;
      changes.push({
        field: `${g.name}: ${def.label}`,
        before: 'jetziger Wert',
        after: typeof v === 'boolean' ? (v ? 'an' : 'aus') : str(v),
      });
      // Same rule as by hand: settings marked stepUp (whitelist) need the code.
      stepUp = def.stepUp;
      break;
    }
    case 'game.move': {
      const g = look.game(str(p.gameId));
      const target = look.server(str(p.serverId));
      if (!g || !target) throw new HttpError(404, 'not_found');
      changes.push({
        field: `${g.name}: Server`,
        before: g.serverName,
        after: `${target.name} (Welt und Einstellungen ziehen mit)`,
      });
      break;
    }
    case 'stack.switchRevision': {
      const sv = look.server(str(p.serverId));
      const rev = look.stackRevision(str(p.serverId), str(p.project), str(p.revisionId));
      if (!sv || !rev) throw new HttpError(404, 'not_found');
      changes.push({
        field: `${sv.name}: Stack ${str(p.project)}`,
        before: (look.stackImages(str(p.serverId), str(p.project)) ?? []).join(', ') || 'jetzt',
        after: `Version vom ${dateTime.format(new Date(rev.createdAt))}: ${rev.images.join(', ')}`,
      });
      break;
    }
    case 'stack.pinImage': {
      const sv = look.server(str(p.serverId));
      if (!sv) throw new HttpError(404, 'not_found');
      changes.push({
        field: `${sv.name}: Stack ${str(p.project)}`,
        before: (look.stackImages(str(p.serverId), str(p.project)) ?? []).join(', ') || 'Tags',
        after: 'jedes Image auf seinem laufenden Digest',
      });
      break;
    }
    case 'app.install': {
      const inst = (p.install ?? {}) as {
        templateId?: unknown;
        serverId?: unknown;
        name?: unknown;
      };
      const sv = look.server(str(inst.serverId));
      if (!sv) throw new HttpError(404, 'not_found');
      changes.push({
        field: `${sv.name}: App`,
        before: 'nicht installiert',
        after: `${str(inst.templateId)} („${str(inst.name)}“)`,
      });
      break;
    }
  }
  return {
    actionType: b.type,
    label: b.label,
    method: b.method,
    path: b.path,
    changes,
    stepUp,
    confirmName,
  };
}

/**
 * "Anwenden": runs the action's existing route as the same admin session (cookie,
 * origin and host are forwarded). Step-up, name confirmation, priorities, RAM
 * checks and audit stay exactly those of the route. Errors come back unchanged.
 */
export async function applyAction(
  app: FastifyInstance,
  request: FastifyRequest,
  action: SuggestionAction,
  confirmName: string | undefined,
): Promise<{ status: number; error: unknown | null; type: SuggestionActionType }> {
  const b = buildAction(action);
  let body = b.body;
  if (b.confirmName) {
    // Typed in by the admin now; the route compares it with the real name.
    body = { ...(body as Record<string, unknown>), confirmName: confirmName ?? '' };
  }
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  for (const h of ['cookie', 'origin', 'host', 'user-agent'] as const) {
    const v = request.headers[h];
    if (typeof v === 'string') headers[h] = v;
  }
  const res = await app.inject({
    method: b.method,
    url: b.path,
    headers,
    payload: JSON.stringify(body),
  });
  if (res.statusCode >= 200 && res.statusCode < 300) {
    return { status: res.statusCode, error: null, type: b.type };
  }
  let parsed: unknown;
  try {
    const e = errorResponseSchema.safeParse(JSON.parse(res.body));
    parsed = e.success ? e.data : null;
  } catch {
    parsed = null;
  }
  return {
    status: res.statusCode,
    error: parsed ?? { ok: false, error: 'internal' },
    type: b.type,
  };
}
