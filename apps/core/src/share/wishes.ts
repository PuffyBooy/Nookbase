import {
  checkSettingValue,
  shareWishSchema,
  WISH_KEEP_MAX,
  WISH_OPEN_MAX,
  WISH_PER_HOUR,
  wishSchema,
  wishTargetSchema,
  type GameSetting,
  type ShareWish,
  type ShareWishOptions,
  type Wish,
  type WishState,
  type WishTarget,
} from '@hz/shared';
import { z } from 'zod';
import type { Finding } from '../advisor/rules.js';
import { suggestionId } from '../advisor/service.js';
import type { Clock } from '../clock.js';
import { randomToken } from '../crypto.js';
import { writeAudit } from '../db/audit.js';
import type { Db } from '../db/index.js';
import type { GameServerRow } from '../db/schema.js';
import { readSetting, writeSetting } from '../db/settings.js';
import { HttpError } from '../http/errors.js';
import type { GameModsService } from '../games/mods.js';
import type { GameService } from '../games/service.js';
import { ShareError } from './service.js';

/**
 * Wunschliste für Freunde (docs/M24-KI-PLAN.md, Zusatzpaket 5). Stored per game
 * in `settings` (`wishes.<gameId>`, no migration). Labels are built here from
 * trusted data (Modrinth title, setting label, template name), never from the
 * friend's text; the note is display only.
 */

const HOUR = 3_600_000;
export const WISH_RULE_ID = 'wish.accepted';
const key = (gameId: string): string => `wishes.${gameId}`;

const storedSchema = z.object({
  id: z.string(),
  gameId: z.string(),
  shareId: z.string(),
  person: z.string(),
  target: wishTargetSchema,
  label: z.string(),
  note: z.string(),
  voters: z.array(z.string()),
  state: z.enum(['open', 'accepted', 'rejected', 'done']),
  reply: z.string().nullable(),
  createdAt: z.number(),
  decidedAt: z.number().nullable(),
});
type Stored = z.infer<typeof storedSchema>;

const iso = (ms: number): string => new Date(ms).toISOString();

const settingText = (s: GameSetting, v: string | number | boolean): string => {
  if (s.type === 'boolean') return v === true ? 'an' : 'aus';
  if (s.type === 'select') {
    const i = s.options.indexOf(String(v));
    return s.optionLabels?.[i] ?? String(v);
  }
  return String(v);
};

export interface WishDeps {
  db: Db;
  now: Clock;
  games: GameService;
  mods: GameModsService;
  settingsOf: (row: GameServerRow) => GameSetting[];
  /** Discord (event `wish`), never with the text. */
  notify?: (gameId: string) => void;
}

/** The friend may wish for these settings: no free text (only select, boolean, number). */
function wishable(s: GameSetting): boolean {
  return s.type !== 'text' && s.stepUp !== true;
}

export class WishService {
  constructor(private readonly deps: WishDeps) {}

  private read(gameId: string): Stored[] {
    const raw = readSetting(this.deps.db, key(gameId));
    const p = z.array(storedSchema).safeParse(raw ?? []);
    return p.success ? p.data : [];
  }

  private write(gameId: string, list: Stored[]): void {
    writeSetting(this.deps.db, key(gameId), list.slice(0, WISH_KEEP_MAX), this.deps.now());
  }

  private row(gameId: string): GameServerRow {
    const row = this.deps.games.row(gameId);
    if (!row) throw new ShareError(404, 'not_found');
    return row;
  }

  options(gameId: string): ShareWishOptions {
    const row = this.row(gameId);
    const settings = this.deps.settingsOf(row).filter(wishable);
    return {
      settings: settings.slice(0, 60).map((s) => ({
        key: s.key,
        label: s.label.slice(0, 80),
        type: s.type,
        options:
          s.type === 'select'
            ? s.options.map((v, i) => ({
                value: v,
                label: (s.optionLabels?.[i] ?? v).slice(0, 80),
              }))
            : s.type === 'boolean'
              ? [
                  { value: 'true', label: 'an' },
                  { value: 'false', label: 'aus' },
                ]
              : [],
        min: s.type === 'number' ? s.min : null,
        max: s.type === 'number' ? s.max : null,
      })),
      templates: [...this.deps.games.templates.values()]
        .map((t) => ({ id: t.template.id, name: t.template.name.slice(0, 80) }))
        .sort((a, b) => a.name.localeCompare(b.name, 'de'))
        .slice(0, 60),
      mods: this.deps.mods.targetOf(row) !== null,
    };
  }

  private toFriend(w: Stored, shareId: string): ShareWish {
    return shareWishSchema.parse({
      id: w.id,
      target: w.target,
      label: w.label.slice(0, 160),
      note: w.note,
      votes: w.voters.length,
      own: w.shareId === shareId,
      voted: w.voters.includes(shareId),
      state: w.state,
      reply: w.reply,
      createdAt: iso(w.createdAt),
    });
  }

  private toAdmin(w: Stored): Wish {
    return wishSchema.parse({
      id: w.id,
      target: w.target,
      label: w.label.slice(0, 160),
      note: w.note,
      votes: w.voters.length,
      state: w.state,
      reply: w.reply,
      createdAt: iso(w.createdAt),
      person: w.person.slice(0, 40),
      shareId: w.shareId,
    });
  }

  /** The friend's view of the game's wishes (no names of other friends). */
  friendList(gameId: string, shareId: string): ShareWish[] {
    this.markDone(gameId);
    return this.read(gameId).map((w) => this.toFriend(w, shareId));
  }

  list(gameId: string): Wish[] {
    if (!this.deps.games.row(gameId)) throw new HttpError(404, 'not_found');
    this.markDone(gameId);
    return this.read(gameId).map((w) => this.toAdmin(w));
  }

  /** Checks the target against the game and builds the label from trusted data. */
  private async checked(
    row: GameServerRow,
    t: WishTarget,
  ): Promise<{ target: WishTarget; label: string }> {
    switch (t.kind) {
      case 'mod': {
        const tgt = this.deps.mods.targetOf(row);
        if (!tgt) throw new ShareError(400, 'invalid_input');
        let info: { id: string; title: string } | null;
        try {
          info = await this.deps.mods.projectInfo(t.projectId);
        } catch {
          throw new ShareError(503, 'unavailable');
        }
        if (!info) throw new ShareError(400, 'invalid_input');
        // The title the friend sent is replaced by Modrinth's.
        const title = info.title.slice(0, 100);
        return {
          target: { kind: 'mod', projectId: info.id, title },
          label: `${tgt.kind === 'plugins' ? 'Plugin' : 'Mod'} ${title}`,
        };
      }
      case 'setting': {
        const def = this.deps.settingsOf(row).find((s) => s.key === t.key);
        if (!def || !wishable(def)) throw new ShareError(400, 'invalid_input');
        const raw =
          def.type === 'boolean' && typeof t.value === 'string' ? t.value === 'true' : t.value;
        const value = checkSettingValue(def, raw);
        if (value === null) throw new ShareError(400, 'invalid_input');
        return {
          target: { kind: 'setting', key: def.key, value },
          label: `${def.label}: ${settingText(def, value)}`,
        };
      }
      case 'game': {
        const tpl = this.deps.games.templates.get(t.templateId)?.template;
        if (!tpl) throw new ShareError(400, 'invalid_input');
        return { target: { kind: 'game', templateId: tpl.id }, label: `Neues Spiel: ${tpl.name}` };
      }
    }
  }

  private sameTarget(a: WishTarget, b: WishTarget): boolean {
    return JSON.stringify(a) === JSON.stringify(b);
  }

  /**
   * A new wish of a friend. The same open wish again counts as +1. Limits: at most
   * WISH_OPEN_MAX open wishes per game (409 busy), WISH_PER_HOUR new ones per link
   * (429).
   */
  async create(
    link: { id: string; gameId: string; person: string },
    target: WishTarget,
    note: string,
  ): Promise<{ wish: Stored; isNew: boolean }> {
    const row = this.row(link.gameId);
    // The per-link limit comes first: a limited link causes no Modrinth lookup.
    const now = this.deps.now();
    const recent = this.read(link.gameId).filter(
      (w) => w.shareId === link.id && now - w.createdAt < HOUR,
    );
    if (recent.length >= WISH_PER_HOUR) {
      const oldest = Math.min(...recent.map((w) => w.createdAt));
      throw new ShareError(429, 'rate_limited', {
        retryAfter: Math.max(1, Math.ceil((oldest + HOUR - now) / 1000)),
      });
    }
    const c = await this.checked(row, target);
    const list = this.read(link.gameId);
    const same = list.find((w) => w.state === 'open' && this.sameTarget(w.target, c.target));
    if (same) {
      if (!same.voters.includes(link.id)) same.voters.push(link.id);
      this.write(link.gameId, list);
      return { wish: same, isNew: false };
    }
    if (list.filter((w) => w.state === 'open').length >= WISH_OPEN_MAX) {
      throw new ShareError(409, 'busy');
    }
    const wish: Stored = {
      id: randomToken(12),
      gameId: link.gameId,
      shareId: link.id,
      person: link.person,
      target: c.target,
      label: c.label,
      note,
      voters: [link.id],
      state: 'open',
      reply: null,
      createdAt: now,
      decidedAt: null,
    };
    this.write(link.gameId, [wish, ...list]);
    this.deps.notify?.(link.gameId);
    return { wish, isNew: true };
  }

  /** +1 (once per link; again removes nothing). Only open wishes. */
  vote(link: { id: string; gameId: string }, wishId: string): Stored {
    const list = this.read(link.gameId);
    const w = list.find((x) => x.id === wishId);
    if (!w) throw new ShareError(404, 'not_found');
    if (w.state !== 'open') throw new ShareError(409, 'busy');
    if (!w.voters.includes(link.id)) w.voters.push(link.id);
    this.write(link.gameId, list);
    return w;
  }

  private decide(gameId: string, wishId: string, state: WishState, reply: string | null): Stored {
    if (!this.deps.games.row(gameId)) throw new HttpError(404, 'not_found');
    const list = this.read(gameId);
    const w = list.find((x) => x.id === wishId);
    if (!w) throw new HttpError(404, 'not_found');
    if (w.state !== 'open') throw new HttpError(409, 'conflict', undefined, 'Schon entschieden.');
    w.state = state;
    w.reply = reply;
    w.decidedAt = this.deps.now();
    this.write(gameId, list);
    writeAudit(this.deps.db, this.deps.now(), {
      actor: 'admin',
      action: state === 'accepted' ? 'wish.accepted' : 'wish.rejected',
      target: gameId,
      details: { wishId, kind: w.target.kind },
    });
    return w;
  }

  accept(gameId: string, wishId: string): { wish: Wish; suggestionId: string } {
    const w = this.decide(gameId, wishId, 'accepted', null);
    return { wish: this.toAdmin(w), suggestionId: suggestionId(WISH_RULE_ID, w.id) };
  }

  reject(gameId: string, wishId: string, reply: string): Wish {
    return this.toAdmin(this.decide(gameId, wishId, 'rejected', reply === '' ? null : reply));
  }

  /** Accepted mod wishes whose mod is installed now are done. */
  private markDone(gameId: string): void {
    const list = this.read(gameId);
    const installed = new Set(this.deps.mods.installedProjects(gameId).map((m) => m.projectId));
    const row = this.deps.games.row(gameId);
    let changed = false;
    for (const w of list) {
      if (w.state !== 'accepted') continue;
      if (
        (w.target.kind === 'mod' && installed.has(w.target.projectId)) ||
        (w.target.kind === 'setting' && row && this.settingApplied(row, w.target))
      ) {
        w.state = 'done';
        changed = true;
      }
    }
    if (changed) this.write(gameId, list);
  }

  /** A setting behind a template field: done when the field has the value. */
  private settingApplied(row: GameServerRow, t: Extract<WishTarget, { kind: 'setting' }>): boolean {
    const def = this.deps.settingsOf(row).find((s) => s.key === t.key);
    if (def?.target.kind !== 'field') return false;
    const v = this.deps.games.fieldValuesOf(row)[def.target.field];
    return v === t.value || String(v) === String(t.value);
  }

  /** Accepted wishes as suggestions (title = the trusted label, the note is evidence only). */
  findings(): Finding[] {
    const out: Finding[] = [];
    for (const g of this.deps.games.list()) {
      this.markDone(g.id);
      for (const w of this.read(g.id)) {
        if (w.state !== 'accepted') continue;
        const action =
          w.target.kind === 'mod'
            ? {
                type: 'game.installMod' as const,
                params: {
                  gameId: g.id,
                  projectId: w.target.projectId,
                  title: w.target.title.slice(0, 80),
                },
              }
            : w.target.kind === 'setting'
              ? {
                  type: 'game.setSetting' as const,
                  params: { gameId: g.id, key: w.target.key, value: w.target.value },
                }
              : null;
        out.push({
          ruleId: WISH_RULE_ID,
          key: w.id,
          area: 'game',
          severity: 'info',
          title: `Wunsch von Freunden: ${w.label}`.slice(0, 160),
          why:
            w.target.kind === 'game'
              ? `${w.voters.length} Freunde wünschen sich ein neues Spiel. Leg es unter Gameserver an.`
              : `${w.voters.length} ${w.voters.length === 1 ? 'Freund wünscht' : 'Freunde wünschen'} sich das. Du hast angenommen; „Anwenden“ fragt wie von Hand.`,
          evidence: w.note === '' ? [] : [`Notiz: ${w.note}`.slice(0, 200)],
          serverId: g.serverId,
          serverName: g.serverName,
          target: { kind: 'game', id: g.id, name: g.name },
          action,
        });
      }
    }
    return out;
  }

  /** Open wishes for the AI snapshot (the caller wraps the note as foreign text). */
  open(): { gameId: string; label: string; votes: number; note: string }[] {
    return this.deps.games.list().flatMap((g) =>
      this.read(g.id)
        .filter((w) => w.state === 'open')
        .map((w) => ({ gameId: g.id, label: w.label, votes: w.voters.length, note: w.note })),
    );
  }

  /** A game is deleted: its wishes go too. */
  forget(gameId: string): void {
    writeSetting(this.deps.db, key(gameId), [], this.deps.now());
  }
}
