import type { FastifyBaseLogger } from 'fastify';
import {
  checkSettingValue,
  gameConfigReadDataSchema,
  gameruleName,
  type GameStatusData,
  parseSettingValue,
  settingValueText,
  type GameSetting,
  type GameSettingsResponse,
  type GameSettingsUpdateResponse,
  type GameSettingView,
  type ServerPropertyKey,
  type SettingValue,
} from '@hz/shared';
import type { Clock } from '../clock.js';
import { writeAudit } from '../db/audit.js';
import type { Db } from '../db/index.js';
import type { GameServerRow } from '../db/schema.js';
import { readSetting, writeSetting } from '../db/settings.js';
import { HttpError } from '../http/errors.js';
import { rpcHttpError } from '../servers/routes.js';
import type { GameService } from './service.js';

/**
 * M24 game settings as a form (template.json settings[], api/game-settings.ts).
 *
 * - properties: read/written by the agent (game.config.read/set), only
 *   allowlisted keys, values checked by the schema here and on the agent.
 * - field: a template field (compose env), written with compose.write without a
 *   restart; the next restart recreates the container.
 * - gamerule: only live over RCON while the game runs.
 *
 * Live changes run one RCON command built from the template's fixed command and
 * the checked value. There is no way to send another command through here.
 * Saved values that the running game does not use yet are kept as "pending"
 * (settings table, no migration) until the next (re)start.
 */

const CONFIG_TIMEOUT_MS = 20_000;
/** Game rule reads are cached so opening the tab does not flood RCON. */
const GAMERULE_CACHE_MS = 15_000;
/** At most this many settings RCON commands per game in RCON_WINDOW_MS. */
const RCON_LIMIT = 30;
const RCON_WINDOW_MS = 10_000;
const pendingKey = (id: string): string => `game.settings.pending:${id}`;

export const NOT_RUNNING_TEXT = 'Nur bei laufendem Server';
const RESTART_NOTE = 'Gespeichert, wirkt nach Neustart';
const STOPPED_NOTE = 'Gespeichert, wirkt beim nächsten Start';
const RCON_FAILED_NOTE = 'RCON nicht erreichbar, wirkt nach Neustart';

interface Pending {
  keys: string[];
  /** The next restart of the running game must recreate it (compose env changed). */
  recreate: boolean;
}

function asHttp(err: unknown): HttpError {
  return err instanceof HttpError ? err : rpcHttpError(err);
}

/**
 * The RCON command of a live setting for a checked value, or null when it has
 * none. Game rules use the name for the server's Minecraft version (`mcVersion`,
 * null = unknown = 1.21.11+ names).
 */
export function liveCommand(
  s: GameSetting,
  v: SettingValue,
  mcVersion: string | null = null,
): string | null {
  if (s.live === 'restart') return null;
  const text = settingValueText(v);
  const word = s.live.values ? s.live.values[text] : text;
  // Only words: a value never brings spaces, quotes or separators into RCON.
  if (word === undefined || !/^[A-Za-z0-9_.-]{1,20}$/.test(word)) return null;
  if (s.target.kind === 'gamerule') {
    const name = gameruleName(s.target, mcVersion);
    return name === null ? null : `gamerule ${name} ${word}`;
  }
  return s.live.rcon.replace('{value}', word);
}

/**
 * Minecraft version of a game: the pinned VERSION field, else the version the
 * server reported ("Paper 1.21.4"), else null (unknown).
 */
export function minecraftVersionOf(
  values: Record<string, unknown>,
  statusJson: string | null,
): string | null {
  const v = values.VERSION;
  if (typeof v === 'string' && /^\d+\.\d+(?:\.\d+)?$/.test(v)) return v;
  let st: GameStatusData | null;
  try {
    st = statusJson === null ? null : (JSON.parse(statusJson) as GameStatusData);
  } catch {
    st = null;
  }
  return /(\d+\.\d+(?:\.\d+)?)/.exec(st?.version ?? '')?.[1] ?? null;
}

export const GAMERULE_GONE_TEXT = 'Gibt es in dieser Minecraft-Version nicht mehr';

/** `Gamerule keepInventory is currently set to: false` -> `false`. */
export function gameruleOutput(text: string): string | null {
  const m = /(?:set to|is)\s*:?\s*(true|false|-?\d{1,9})\s*$/i.exec(text.trim());
  return m?.[1]?.toLowerCase() ?? null;
}

export class GameSettingsService {
  private readonly gameruleCache = new Map<string, { at: number; values: Map<string, string> }>();
  private readonly rconHits = new Map<string, number[]>();

  constructor(
    private readonly deps: { db: Db; now: Clock; games: GameService; log: FastifyBaseLogger },
  ) {
    deps.games.onRunStart((id) => this.clearPending(id));
    deps.games.setRecreateCheck((id) => this.pending(id).recreate);
    deps.games.onChange((id, deleted) => {
      if (deleted) this.clearPending(id);
    });
  }

  settingsOf(row: GameServerRow): GameSetting[] {
    return this.deps.games.templates.get(row.templateId)?.template.settings ?? [];
  }

  private pending(id: string): Pending {
    const v = readSetting(this.deps.db, pendingKey(id)) as Partial<Pending> | undefined;
    return {
      keys: Array.isArray(v?.keys) ? v.keys.filter((k) => typeof k === 'string') : [],
      recreate: v?.recreate === true,
    };
  }

  private clearPending(id: string): void {
    if (readSetting(this.deps.db, pendingKey(id)) === undefined) return;
    writeSetting(this.deps.db, pendingKey(id), { keys: [], recreate: false }, this.deps.now());
  }

  private running(row: GameServerRow): boolean {
    return row.phase === 'running' && !row.sleeping && this.deps.games.containerUsage(row).running;
  }

  private rconOk(row: GameServerRow): boolean {
    return this.deps.games.hasRcon(row.id);
  }

  private limited(id: string): boolean {
    const now = this.deps.now();
    const hits = (this.rconHits.get(id) ?? []).filter((t) => now - t < RCON_WINDOW_MS);
    if (hits.length >= RCON_LIMIT) {
      this.rconHits.set(id, hits);
      return true;
    }
    hits.push(now);
    this.rconHits.set(id, hits);
    return false;
  }

  private async rcon(row: GameServerRow, command: string): Promise<string> {
    if (this.limited(row.id)) throw new HttpError(429, 'rate_limited', 10);
    return this.deps.games.rconFixed(row.id, command);
  }

  private async readProperties(row: GameServerRow, keys: ServerPropertyKey[]) {
    if (keys.length === 0) return { ok: true as const, values: new Map<string, string>() };
    try {
      const data = await this.deps.games.callAgent(
        row,
        'game.config.read',
        { gameId: row.name, file: 'server.properties', keys },
        CONFIG_TIMEOUT_MS,
      );
      const parsed = gameConfigReadDataSchema.safeParse(data);
      if (!parsed.success) return { ok: false as const };
      return { ok: true as const, values: new Map(Object.entries(parsed.data.values)) };
    } catch {
      return { ok: false as const };
    }
  }

  private mcVersion(row: GameServerRow): string | null {
    return minecraftVersionOf(this.deps.games.fieldValuesOf(row), row.statusJson);
  }

  /** Reads game rules by their version name; the map is keyed by that name. */
  private async readGamerules(row: GameServerRow, rules: string[]): Promise<Map<string, string>> {
    const cached = this.gameruleCache.get(row.id);
    if (cached && this.deps.now() - cached.at < GAMERULE_CACHE_MS) return cached.values;
    const values = new Map<string, string>();
    let complete = true;
    for (const rule of rules) {
      try {
        const out = gameruleOutput(await this.rcon(row, `gamerule ${rule}`));
        if (out !== null) values.set(rule, out);
      } catch {
        complete = false;
        break;
      }
    }
    // A partial read (RCON failed midway) is shown once but never cached.
    if (complete) this.gameruleCache.set(row.id, { at: this.deps.now(), values });
    return values;
  }

  async view(id: string): Promise<GameSettingsResponse> {
    const row = this.deps.games.row(id);
    if (!row) throw new HttpError(404, 'not_found');
    const settings = this.settingsOf(row);
    const online = this.deps.games.agentOnline(row);
    const running = this.running(row);
    const rconOk = this.rconOk(row);
    const pending = this.pending(id);
    const propKeys = settings.flatMap((s) =>
      s.target.kind === 'properties' ? [s.target.key] : [],
    );
    const mc = this.mcVersion(row);
    const nameOf = (s: GameSetting): string | null =>
      s.target.kind === 'gamerule' ? gameruleName(s.target, mc) : null;
    const rules = settings.flatMap((s) => {
      const n = nameOf(s);
      return n === null ? [] : [n];
    });
    const props = online ? await this.readProperties(row, propKeys) : { ok: false as const };
    const gamerules =
      running && online && rconOk && rules.length > 0
        ? await this.readGamerules(row, rules)
        : new Map<string, string>();
    const fields = this.deps.games.fieldValuesOf(row);

    const views: GameSettingView[] = settings.map((s) => {
      const liveNow =
        s.live !== 'restart' &&
        running &&
        online &&
        rconOk &&
        (nameOf(s) !== null || s.target.kind !== 'gamerule');
      let value: SettingValue | null = null;
      let source: GameSettingView['source'] = 'none';
      let unavailable: string | null = null;
      switch (s.target.kind) {
        case 'properties': {
          if (!online) unavailable = 'Agent offline';
          else if (!props.ok) unavailable = 'Konfiguration nicht lesbar';
          else {
            const raw = props.values.get(s.target.key);
            value = raw === undefined ? s.default : parseSettingValue(s, raw);
            source = 'file';
          }
          break;
        }
        case 'field': {
          const raw = fields[s.target.field];
          const v = raw === undefined ? s.default : checkSettingValue(s, raw);
          value = v;
          source = 'field';
          if (!online) unavailable = 'Agent offline';
          break;
        }
        case 'gamerule': {
          const name = nameOf(s);
          if (name === null) unavailable = GAMERULE_GONE_TEXT;
          else if (!running || !rconOk) unavailable = NOT_RUNNING_TEXT;
          else if (!online) unavailable = 'Agent offline';
          else {
            const raw = gamerules.get(name);
            value = raw === undefined ? null : parseSettingValue(s, raw);
            source = 'rcon';
          }
          break;
        }
      }
      return {
        setting: s,
        value,
        source,
        liveNow,
        pending: pending.keys.includes(s.key),
        unavailable,
      };
    });
    return {
      settings: views,
      running,
      agentOnline: online,
      restartNeeded: running && (pending.keys.length > 0 || pending.recreate),
    };
  }

  /** Keys of settings in `values` that need step-up (checked by the route first). */
  stepUpKeys(row: GameServerRow, values: Record<string, unknown>): string[] {
    const byKey = new Map(this.settingsOf(row).map((s) => [s.key, s]));
    return Object.keys(values).filter((k) => byKey.get(k)?.stepUp === true);
  }

  async update(id: string, input: Record<string, unknown>): Promise<GameSettingsUpdateResponse> {
    const row = this.deps.games.row(id);
    if (!row) throw new HttpError(404, 'not_found');
    const byKey = new Map(this.settingsOf(row).map((s) => [s.key, s]));
    const changes: { s: GameSetting; v: SettingValue }[] = [];
    for (const [key, raw] of Object.entries(input)) {
      const s = byKey.get(key);
      if (!s) throw new HttpError(400, 'invalid_input', undefined, 'Unbekannte Einstellung');
      const v = checkSettingValue(s, raw);
      if (v === null) {
        throw new HttpError(400, 'invalid_input', undefined, `${s.label}: ungültiger Wert`);
      }
      changes.push({ s, v });
    }
    if (changes.length === 0) throw new HttpError(400, 'invalid_input');
    if (this.deps.games.isBusy(id)) throw new HttpError(409, 'busy');
    const online = this.deps.games.agentOnline(row);
    if (!online) throw new HttpError(409, 'agent_offline');
    const running = this.running(row);
    const rconOk = this.rconOk(row);
    if (changes.some((c) => c.s.target.kind === 'gamerule') && !(running && rconOk)) {
      throw new HttpError(409, 'conflict', undefined, `Spielregeln: ${NOT_RUNNING_TEXT}`);
    }

    // 1. Game rules first: they only exist live, a failure stops the whole change.
    const mc = this.mcVersion(row);
    const live = new Set<string>();
    try {
      return await this.applyChanges(row, changes, mc, live, running, rconOk);
    } catch (err) {
      // Game rules already sent stay live: the audit says which ones.
      if (live.size > 0) {
        writeAudit(this.deps.db, this.deps.now(), {
          actor: 'admin',
          action: 'game.settings_partial',
          target: row.id,
          details: {
            name: row.name,
            live: [...live].sort(),
            failed: changes
              .map((c) => c.s.key)
              .filter((k) => !live.has(k))
              .sort(),
            error: err instanceof HttpError ? err.code : 'internal',
          },
        });
      }
      throw err;
    }
  }

  private async applyChanges(
    row: GameServerRow,
    changes: { s: GameSetting; v: SettingValue }[],
    mc: string | null,
    live: Set<string>,
    running: boolean,
    rconOk: boolean,
  ): Promise<GameSettingsUpdateResponse> {
    const id = row.id;
    for (const c of changes) {
      if (c.s.target.kind !== 'gamerule') continue;
      const cmd = liveCommand(c.s, c.v, mc);
      if (cmd === null) {
        throw new HttpError(409, 'conflict', undefined, `${c.s.label}: ${GAMERULE_GONE_TEXT}`);
      }
      try {
        await this.rcon(row, cmd);
      } catch (err) {
        const e = asHttp(err);
        if (e.status === 429) throw e;
        throw new HttpError(502, 'agent_error', undefined, 'RCON nicht erreichbar');
      }
      live.add(c.s.key);
    }
    if (live.size > 0) this.gameruleCache.delete(id);

    // 2. Persist config file keys and template fields.
    const props: Partial<Record<ServerPropertyKey, string>> = {};
    const fields: Record<string, SettingValue> = {};
    for (const c of changes) {
      if (c.s.target.kind === 'properties') props[c.s.target.key] = settingValueText(c.v);
      if (c.s.target.kind === 'field') fields[c.s.target.field] = c.v;
    }
    try {
      if (Object.keys(props).length > 0) {
        await this.deps.games.callAgent(
          row,
          'game.config.set',
          { gameId: row.name, file: 'server.properties', values: props },
          CONFIG_TIMEOUT_MS,
        );
      }
    } catch (err) {
      throw asHttp(err);
    }
    const composeChanged =
      Object.keys(fields).length > 0 ? await this.deps.games.writeFieldValues(id, fields) : false;

    // 3. Live where the template has a fixed command and the game runs.
    const results: GameSettingsUpdateResponse['results'] = [];
    const pendingNow: string[] = [];
    for (const c of changes) {
      if (live.has(c.s.key)) {
        results.push({ key: c.s.key, applied: 'live', note: 'Sofort aktiv' });
        continue;
      }
      const cmd = liveCommand(c.s, c.v, mc);
      if (cmd !== null && running && rconOk) {
        try {
          await this.rcon(row, cmd);
          results.push({ key: c.s.key, applied: 'live', note: 'Sofort aktiv' });
          continue;
        } catch {
          pendingNow.push(c.s.key);
          results.push({ key: c.s.key, applied: 'restart', note: RCON_FAILED_NOTE });
          continue;
        }
      }
      if (running) pendingNow.push(c.s.key);
      results.push({
        key: c.s.key,
        applied: 'restart',
        note: running ? RESTART_NOTE : STOPPED_NOTE,
      });
    }
    if (running) {
      const prev = this.pending(id);
      writeSetting(
        this.deps.db,
        pendingKey(id),
        {
          keys: [...new Set([...prev.keys, ...pendingNow])].sort(),
          recreate: prev.recreate || composeChanged,
        },
        this.deps.now(),
      );
    }
    return { results, view: await this.view(id) };
  }
}
