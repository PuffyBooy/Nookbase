import { z } from 'zod';
import {
  WORLD_TYPE_VALUE,
  WORLDS_MAX,
  worldFolder,
  worldListResponseSchema,
  worldTypeSchema,
  type WorldListResponse,
  type WorldType,
} from '@hz/shared';
import type { Clock } from '../clock.js';
import { writeAudit } from '../db/audit.js';
import type { Db } from '../db/index.js';
import { readSetting, writeSetting } from '../db/settings.js';
import { HttpError } from '../http/errors.js';
import type { GameService } from './service.js';

/**
 * M27 worlds: several worlds per game below data/worlds/<name>/ (the first one
 * stays data/world). The active world is the template field worlds.levelField
 * (itzg LEVEL); seed and type of a new world go into its seed and type fields
 * before its first start. Metadata in settings `game.worlds.<id>`.
 *
 * Switching: stop cleanly, back up (the active world is in data/), set the
 * level field, start. Deleting (step-up, never the active world) removes
 * data/worlds/<name> through the agent (game.world.remove).
 */

const worldsKey = (gameId: string): string => `game.worlds.${gameId}`;
const metaSchema = z.object({
  name: z.string(),
  label: z.string(),
  seed: z.string(),
  type: worldTypeSchema,
  createdAt: z.number(),
  generated: z.boolean(),
});
type Meta = z.infer<typeof metaSchema>;
const storedSchema = z.object({ worlds: z.array(metaSchema).max(WORLDS_MAX) });
const RPC_TIMEOUT_MS = 5 * 60_000;

type Job = { state: 'running' | 'ok' | 'failed'; step: string };

export class WorldService {
  private readonly jobs = new Map<string, Job>();
  private readonly running = new Set<Promise<void>>();

  constructor(private readonly deps: { db: Db; now: Clock; games: GameService }) {}

  private cfg(gameId: string) {
    const row = this.deps.games.row(gameId);
    if (!row) throw new HttpError(404, 'not_found');
    const t = this.deps.games.templates.get(row.templateId)?.template;
    return { row, worlds: t?.worlds ?? null };
  }

  private stored(gameId: string): Meta[] {
    const s = storedSchema.safeParse(readSetting(this.deps.db, worldsKey(gameId)));
    return s.success ? s.data.worlds : [];
  }

  private save(gameId: string, list: Meta[]): void {
    writeSetting(this.deps.db, worldsKey(gameId), { worlds: list }, this.deps.now());
  }

  private activeName(gameId: string): string {
    const { row, worlds } = this.cfg(gameId);
    if (!worlds) return 'world';
    const v = this.deps.games.fieldValuesOf(row)[worlds.levelField];
    const m = typeof v === 'string' ? /^worlds\/([a-z0-9][a-z0-9-]{0,31})$/.exec(v) : null;
    return m?.[1] ?? 'world';
  }

  /** All worlds with the first one (`world`) always first. */
  private all(gameId: string): Meta[] {
    const { row } = this.cfg(gameId);
    const list = this.stored(gameId);
    if (!list.some((w) => w.name === 'world')) {
      list.unshift({
        name: 'world',
        label: 'Hauptwelt',
        seed: '',
        type: 'normal',
        createdAt: row.createdAt,
        generated: true,
      });
    }
    return list;
  }

  list(gameId: string): WorldListResponse {
    const { worlds } = this.cfg(gameId);
    if (!worlds) return { supported: false, worlds: [], job: null };
    const active = this.activeName(gameId);
    return worldListResponseSchema.parse({
      supported: true,
      worlds: this.all(gameId).map((w) => ({
        name: w.name,
        label: w.label,
        active: w.name === active,
        seed: w.seed,
        type: w.type,
        createdAt: new Date(w.createdAt).toISOString(),
        generated: w.generated || w.name === active,
      })),
      job: this.jobs.get(gameId) ?? null,
    });
  }

  private requireSupported(gameId: string) {
    const c = this.cfg(gameId);
    if (!c.worlds)
      throw new HttpError(409, 'conflict', undefined, 'Diese Vorlage kennt keine Welten.');
    return { row: c.row, worlds: c.worlds };
  }

  create(
    gameId: string,
    w: { name: string; label: string; seed: string; type: WorldType },
  ): WorldListResponse {
    this.requireSupported(gameId);
    const list = this.all(gameId);
    if (list.length >= WORLDS_MAX) {
      throw new HttpError(409, 'conflict', undefined, `Höchstens ${WORLDS_MAX} Welten.`);
    }
    if (list.some((x) => x.name === w.name)) {
      throw new HttpError(409, 'conflict', undefined, 'Name ist vergeben.');
    }
    list.push({ ...w, createdAt: this.deps.now(), generated: false });
    this.save(gameId, list);
    writeAudit(this.deps.db, this.deps.now(), {
      actor: 'admin',
      action: 'game.world_created',
      target: gameId,
      details: { world: w.name, type: w.type },
    });
    return this.list(gameId);
  }

  rename(gameId: string, name: string, label: string): WorldListResponse {
    this.requireSupported(gameId);
    const list = this.all(gameId);
    const w = list.find((x) => x.name === name);
    if (!w) throw new HttpError(404, 'not_found');
    w.label = label;
    this.save(gameId, list);
    return this.list(gameId);
  }

  async remove(gameId: string, name: string, confirmName: string): Promise<WorldListResponse> {
    const { row } = this.requireSupported(gameId);
    if (confirmName !== name) throw new HttpError(400, 'confirm_mismatch');
    if (name === 'world') {
      throw new HttpError(409, 'conflict', undefined, 'Die Hauptwelt bleibt.');
    }
    if (name === this.activeName(gameId)) {
      throw new HttpError(
        409,
        'conflict',
        undefined,
        'Die aktive Welt kann nicht gelöscht werden.',
      );
    }
    const list = this.all(gameId);
    if (!list.some((x) => x.name === name)) throw new HttpError(404, 'not_found');
    if (this.jobs.get(gameId)?.state === 'running' || this.deps.games.isBusy(gameId)) {
      throw new HttpError(409, 'busy');
    }
    await this.deps.games.callAgent(
      row,
      'game.world.remove',
      { gameId: row.name, world: name },
      RPC_TIMEOUT_MS,
    );
    this.save(
      gameId,
      list.filter((x) => x.name !== name),
    );
    writeAudit(this.deps.db, this.deps.now(), {
      actor: 'admin',
      action: 'game.world_deleted',
      target: gameId,
      details: { world: name },
    });
    return this.list(gameId);
  }

  /** Starts the switch in the background; the list shows the job. */
  activate(gameId: string, name: string): WorldListResponse {
    this.requireSupported(gameId);
    const w = this.all(gameId).find((x) => x.name === name);
    if (!w) throw new HttpError(404, 'not_found');
    if (name === this.activeName(gameId)) {
      throw new HttpError(409, 'conflict', undefined, 'Diese Welt ist schon aktiv.');
    }
    if (this.jobs.get(gameId)?.state === 'running' || this.deps.games.isBusy(gameId)) {
      throw new HttpError(409, 'busy');
    }
    this.jobs.set(gameId, { state: 'running', step: 'Server wird gestoppt …' });
    writeAudit(this.deps.db, this.deps.now(), {
      actor: 'admin',
      action: 'game.world_switch',
      target: gameId,
      details: { from: this.activeName(gameId), to: name },
    });
    const p = this.switchTo(gameId, w).catch(() => {
      this.jobs.set(gameId, { state: 'failed', step: 'Wechsel fehlgeschlagen.' });
    });
    this.running.add(p);
    void p.finally(() => this.running.delete(p));
    return this.list(gameId);
  }

  async idle(): Promise<void> {
    while (this.running.size > 0) await Promise.allSettled([...this.running]);
  }

  private async switchTo(gameId: string, w: Meta): Promise<void> {
    const games = this.deps.games;
    const { worlds } = this.requireSupported(gameId);
    const step = (text: string): void => {
      this.jobs.set(gameId, { state: 'running', step: text });
      games.pushEvent(gameId, 'progress', `Welt: ${text}`);
    };
    // Only a server that ran before is started again.
    const wasRunning = games.isRunning(gameId);
    if (wasRunning) await games.action(gameId, 'stop');
    step('Backup der aktiven Welt …');
    const backup = await games.backupNow(gameId);
    if (!backup.ok) {
      this.jobs.set(gameId, {
        state: 'failed',
        step: 'Backup fehlgeschlagen, Welt nicht gewechselt.',
      });
      if (wasRunning) await games.action(gameId, 'start').catch(() => undefined);
      return;
    }
    step(`${w.label} wird aktiviert …`);
    const values: Record<string, string> = { [worlds.levelField]: worldFolder(w.name) };
    if (!w.generated && w.name !== 'world') {
      if (worlds.seedField) values[worlds.seedField] = w.seed;
      if (worlds.typeField) values[worlds.typeField] = WORLD_TYPE_VALUE[w.type];
    }
    await games.update(gameId, { values });
    if (!wasRunning) {
      this.jobs.set(gameId, {
        state: 'ok',
        step: `${w.label} ist aktiv und lädt beim nächsten Start.`,
      });
      return;
    }
    step('Server startet …');
    await games.action(gameId, 'start');
    const list = this.all(gameId).map((x) => (x.name === w.name ? { ...x, generated: true } : x));
    this.save(gameId, list);
    this.jobs.set(gameId, { state: 'ok', step: `${w.label} ist aktiv.` });
  }
}
