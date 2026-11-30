import {
  aiContextSchema,
  foreignText,
  type AiContext,
  type ContainerSummary,
  type GameSummary,
  type ServerDetail,
  type Suggestion,
} from '@hz/shared';
import type { AdvisorInput } from '../advisor/rules.js';
import { isPublicBind } from '../advisor/rules.js';

/**
 * Context builder and pseudonymizer (docs/M24-KI-PLAN.md, Grundsatz 3).
 *
 * Only allowed fields go into the snapshot (aiContextSchema, strict). Every
 * server, container and game gets a ref (`server-1`, `container-3`, `game-1`);
 * the model sees refs instead of ids and answers with refs, which are mapped
 * back here. With `pseudonymize` the ref is also the name, and real names are
 * replaced everywhere in the text (titles of the rule findings).
 *
 * Never part of the snapshot: environment, labels, compose files, logs, MOTD and
 * other game settings, tokens, RCON, share links, Tailscale or public IPs,
 * locations, ids.
 */

export type RefKind = 'server' | 'container' | 'game';

export interface RefEntry {
  kind: RefKind;
  id: string;
  name: string;
}

export interface RefMap {
  byRef: Map<string, RefEntry>;
  refOf: Map<string, string>;
  pseudonymize: boolean;
}

const SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
const SAFE_IMAGE = /^[A-Za-z0-9][A-Za-z0-9_./:@-]{0,255}$/;

function round(v: number | null | undefined, d = 1): number | null {
  if (v === null || v === undefined || !Number.isFinite(v)) return null;
  const f = 10 ** d;
  return Math.round(v * f) / f;
}

function avg(v: readonly number[]): number | null {
  return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null;
}

export interface ContextSources {
  now: number;
  input: AdvisorInput;
  details: ReadonlyMap<string, ServerDetail>;
  containers: readonly (ContainerSummary & { cpuLimit: number | null })[];
  games: readonly GameSummary[];
  findings: readonly Suggestion[];
  pseudonymize: boolean;
  /** M24: open friend wishes; the note is foreign text and always wrapped. */
  wishes?: readonly { gameId: string; label: string; votes: number; note: string }[];
}

export function buildContext(src: ContextSources): { context: AiContext; refs: RefMap } {
  const refs: RefMap = { byRef: new Map(), refOf: new Map(), pseudonymize: src.pseudonymize };
  const counters: Record<RefKind, number> = { server: 0, container: 0, game: 0 };
  const ref = (kind: RefKind, id: string, name: string): string => {
    const key = `${kind}:${id}`;
    const have = refs.refOf.get(key);
    if (have) return have;
    counters[kind] += 1;
    const r = `${kind}-${counters[kind]}`;
    refs.refOf.set(key, r);
    refs.byRef.set(r, { kind, id, name });
    return r;
  };
  const shownName = (r: string, real: string): string =>
    src.pseudonymize || !SAFE_NAME.test(real) ? r : real;

  const servers: AiContext['servers'] = src.input.servers.map((s) => {
    const d = src.details.get(s.id);
    const r = ref('server', s.id, s.name);
    const containers = src.containers
      .filter((c) => c.serverId === s.id)
      .map((c) => {
        const cr = ref('container', c.id, c.name);
        return {
          ref: cr,
          name: shownName(cr, c.name),
          image: SAFE_IMAGE.test(c.image) ? c.image : 'unbekannt',
          state: c.state,
          health: c.health,
          cpuPct: round(c.cpu),
          memMb: c.memBytes === null ? null : Math.round(c.memBytes / 1024 / 1024),
          cpuLimit: c.cpuLimit,
          restartCount: c.restartCount,
          priority: c.priority,
          ports: c.ports
            .filter((p) => p.publicPort !== undefined)
            .map((p) => ({
              port: p.publicPort ?? p.privatePort,
              proto: p.proto,
              bind: isPublicBind(p.ip)
                ? ('all' as const)
                : p.ip?.startsWith('127.') || p.ip === '::1'
                  ? ('local' as const)
                  : ('other' as const),
            })),
        };
      });
    return {
      ref: r,
      name: shownName(r, s.name),
      online: s.online,
      os: d?.server.os ?? null,
      arch: d?.server.arch ?? null,
      cpuCores: s.cpuCores,
      cpuPct: round(d?.server.cpu ?? null),
      ramPct: round(s.ramPct),
      ramPct7dAvg: round(avg(s.ramHours)),
      ramTotalGb: d?.ram ? round(d.ram.totalBytes / 1024 ** 3) : null,
      swapPct: round(avg(s.swapHours)),
      diskMaxPct: round(d?.server.diskPct ?? null),
      updatesPending: s.updates?.total ?? null,
      securityUpdates: s.updates?.security ?? null,
      rebootRequired: s.rebootRequired,
      fail2ban: s.fail2banBanned === null ? ('missing' as const) : ('installed' as const),
      sshOpen: s.listeningPorts.some(
        (p) => p.port === 22 && p.proto === 'tcp' && !p.address.startsWith('127.'),
      ),
      containers,
    };
  });

  const games: AiContext['games'] = src.games.map((g) => {
    const r = ref('game', g.id, g.name);
    const sr = ref('server', g.serverId, g.serverName);
    return {
      ref: r,
      name: shownName(r, g.name),
      game: g.game.slice(0, 60),
      serverRef: sr,
      status: g.status,
      playersOnline: g.players?.online ?? null,
      playersMax: g.players?.max ?? null,
      ramLimitMb: g.ramLimitBytes === null ? null : Math.round(g.ramLimitBytes / 1024 / 1024),
      ramUsedMb: g.ramBytes === null ? null : Math.round(g.ramBytes / 1024 / 1024),
      autoStopMinutes: g.autoStopMinutes,
      lastBackupAgeDays:
        g.lastBackupAt === null ? null : round((src.now - Date.parse(g.lastBackupAt)) / 86_400_000),
    };
  });

  const findings: AiContext['findings'] = src.findings
    .filter((f) => f.source === 'rule' && f.ruleId !== null)
    .slice(0, 200)
    .map((f) => ({
      ruleId: f.ruleId ?? 'rule',
      area: f.area,
      severity: f.severity,
      title: pseudonymizeText(f.title, refs),
      targetRef: f.target ? (refs.refOf.get(`${f.target.kind}:${f.target.id}`) ?? null) : null,
    }));

  const friendWishes: AiContext['friendWishes'] = (src.wishes ?? [])
    .flatMap((w) => {
      const gameRef = refs.refOf.get(`game:${w.gameId}`);
      if (!gameRef) return [];
      return [
        {
          gameRef,
          label: pseudonymizeText(w.label, refs).slice(0, 160),
          votes: w.votes,
          note: w.note === '' ? '' : foreignText(pseudonymizeText(w.note, refs)),
        },
      ];
    })
    .slice(0, 50);

  const context = aiContextSchema.parse({
    generatedAt: new Date(src.now).toISOString(),
    servers,
    games,
    findings,
    friendWishes,
  });
  return { context, refs };
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Replaces real names by refs (only with pseudonymize), longest name first. */
export function pseudonymizeText(text: string, refs: RefMap): string {
  if (!refs.pseudonymize) return text;
  const entries = [...refs.byRef.entries()].sort((a, b) => b[1].name.length - a[1].name.length);
  let out = text;
  for (const [r, e] of entries) {
    if (e.name.length < 2) continue;
    out = out.replace(
      new RegExp(`(?<![A-Za-z0-9_.-])${escapeRe(e.name)}(?![A-Za-z0-9_-])`, 'g'),
      r,
    );
  }
  return out;
}

/** Back-translation for display: refs in model text become real names again. */
export function restoreNames(text: string, refs: RefMap): string {
  return text.replace(
    /\b(?:server|container|game)-\d{1,4}\b/g,
    (r) => refs.byRef.get(r)?.name ?? r,
  );
}

const ID_PARAM_KIND: Record<string, RefKind> = {
  containerId: 'container',
  serverId: 'server',
  gameId: 'game',
};

/**
 * Maps refs in action params back to ids. Every id param must be a ref of the
 * right kind from this snapshot; anything else (a guessed id, a ref of another
 * kind) returns null and the suggestion is dropped.
 */
export function restoreParams(params: unknown, refs: RefMap): Record<string, unknown> | null {
  if (!params || typeof params !== 'object' || Array.isArray(params)) return null;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(params as Record<string, unknown>)) {
    const kind = Object.hasOwn(ID_PARAM_KIND, k) ? ID_PARAM_KIND[k] : undefined;
    if (kind) {
      const e = typeof v === 'string' ? refs.byRef.get(v) : undefined;
      if (!e || e.kind !== kind) return null;
      out[k] = e.id;
    } else if (v && typeof v === 'object' && !Array.isArray(v)) {
      const inner = restoreParams(v, refs);
      if (!inner) return null;
      out[k] = inner;
    } else {
      out[k] = v;
    }
  }
  return out;
}
