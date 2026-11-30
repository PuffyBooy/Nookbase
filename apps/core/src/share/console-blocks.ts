import { z } from 'zod';
import {
  consoleUsage,
  FRIEND_CONSOLE_BLOCKS,
  FRIEND_CONSOLE_DEFAULT,
  type ConsoleBlock,
} from '@hz/shared';
import type { Db } from '../db/index.js';
import { readSetting, writeSetting } from '../db/settings.js';

/**
 * M27 restricted console for friends (share right `console`): which building
 * blocks a link may use. Stored per link in settings `share.console.<linkId>`;
 * without an entry the link gets FRIEND_CONSOLE_DEFAULT. Only blocks the
 * template offers count, so a stale id never widens anything.
 */

export const consoleKey = (shareId: string): string => `share.console.${shareId}`;
const storedSchema = z.object({ blocks: z.array(z.string().max(20)).max(20) });

export function templateBlocks(templateId: string): readonly ConsoleBlock[] {
  return FRIEND_CONSOLE_BLOCKS[templateId] ?? [];
}

export function blockView(b: ConsoleBlock) {
  return { id: b.id, label: b.label, description: b.description, usage: consoleUsage(b) };
}

/** Block ids configured for a link (or the defaults). */
export function configuredIds(db: Db, shareId: string): string[] {
  const s = storedSchema.safeParse(readSetting(db, consoleKey(shareId)));
  return s.success ? s.data.blocks : [...FRIEND_CONSOLE_DEFAULT];
}

/** The blocks a link may use on its game's template, in the template's order. */
export function blocksFor(db: Db, shareId: string, templateId: string): ConsoleBlock[] {
  const ids = new Set(configuredIds(db, shareId));
  return templateBlocks(templateId).filter((b) => ids.has(b.id));
}

export function setBlocks(db: Db, shareId: string, ids: readonly string[], now: number): void {
  writeSetting(db, consoleKey(shareId), { blocks: [...ids] }, now);
}

/**
 * Chat and join/leave lines of a Minecraft log, reduced to the message
 * (`<Steve> hallo`, `Steve joined the game`). Everything else (admin commands,
 * logins with IP addresses, errors, other output) is dropped.
 */
export function chatLine(raw: string): string | null {
  const msg = /\]:\s(.*)$/.exec(raw)?.[1] ?? raw;
  const m = msg.replace(/^\[Not Secure\]\s/, '');
  if (/^<[A-Za-z0-9_]{3,16}> [^\p{Cc}\p{Cf}]{1,256}$/u.test(m)) return maskIps(m);
  if (/^[A-Za-z0-9_]{3,16} (?:joined|left) the game$/.test(m)) return m;
  return null;
}

/**
 * Friends with only `console` never see addresses, also not typed into the chat:
 * IPv4 and IPv6 (with `::` or at least four groups) become "[IP]". Linear patterns only.
 */
export function maskIps(text: string): string {
  return text
    .replace(/(?<![\d.])\d{1,3}(?:\.\d{1,3}){3}(?![\d.])/g, '[IP]')
    .replace(/[0-9A-Fa-f:]{2,45}/g, (c) =>
      c.includes('::') || c.split(':').length >= 4 ? '[IP]' : c,
    );
}
