import { randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, realpath, rename, unlink, type FileHandle } from 'node:fs/promises';
import path from 'node:path';
import {
  configValueSchema,
  gameConfigFileSchema,
  serverPropertyKeySchema,
  type GameConfigReadData,
  type GameConfigSetData,
  type RpcParams,
} from '@hz/shared';
import { GAME_NAME, resolveGameDir } from './game-common.js';
import { ActionError, type ActionContext } from './types.js';

/**
 * game.config.read / game.config.set (M24 settings).
 *
 * File: /opt/homelab/games/<gameId>/data/<file>, file from the allowlist
 * (server.properties). The game folder and `data` must be real directories, the
 * file a regular file (opened with O_NOFOLLOW). Only allowlisted keys are read or
 * written, so RCON passwords and other lines never leave the file and never change.
 * Values are checked again here (defense in depth against a compromised core):
 * no line break, quote, `;`, backslash, `=` or `$`.
 */

export const CONFIG_MAX_BYTES = 256 * 1024;
const TEMP_RE = /^\.cfg-[0-9a-f]{12}\.part$/;

interface ConfigPath {
  data: string;
  file: string;
  dataUid: number;
  dataGid: number;
}

async function resolveConfig(
  homelabRoot: string,
  gameId: string,
  file: string,
): Promise<ConfigPath> {
  if (!GAME_NAME.test(gameId)) throw new ActionError('bad_path', 'invalid game name');
  if (!gameConfigFileSchema.safeParse(file).success) {
    throw new ActionError('not_allowed', 'file not allowed');
  }
  const game = await resolveGameDir(path.join(homelabRoot, 'games', gameId), homelabRoot);
  if (path.basename(game.dir) !== gameId) throw new ActionError('bad_path', 'game folder mismatch');
  const data = path.join(game.dir, 'data');
  const st = await lstat(data).catch(() => null);
  if (!st) throw new ActionError('not_found', 'the game has no data folder', false);
  if (!st.isDirectory() || (await realpath(data).catch(() => null)) !== data) {
    throw new ActionError('bad_path', 'data must be a real directory');
  }
  return { data, file: path.join(data, file), dataUid: st.uid, dataGid: st.gid };
}

/** Opens the config file read-only; null when it does not exist. Refuses symlinks. */
async function openConfig(p: string): Promise<FileHandle | null> {
  const st = await lstat(p).catch(() => null);
  if (!st) return null;
  if (!st.isFile()) throw new ActionError('bad_path', 'config is not a regular file');
  let fh: FileHandle;
  try {
    fh = await open(p, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch {
    throw new ActionError('bad_path', 'config cannot be opened');
  }
  const fst = await fh.stat();
  if (!fst.isFile() || fst.size > CONFIG_MAX_BYTES) {
    await fh.close();
    throw new ActionError('bad_path', 'config is not a regular file or too large');
  }
  return fh;
}

async function readText(fh: FileHandle): Promise<string> {
  const buf = Buffer.alloc(CONFIG_MAX_BYTES + 1);
  let pos = 0;
  for (;;) {
    const { bytesRead } = await fh.read(buf, pos, buf.length - pos, pos);
    if (bytesRead === 0) break;
    pos += bytesRead;
    if (pos > CONFIG_MAX_BYTES) throw new ActionError('bad_path', 'config too large');
  }
  return buf.subarray(0, pos).toString('utf8');
}

/** Key of a properties line (`key=value`, `key: value`, `key value`), null for comments/blank. */
export function lineKey(line: string): string | null {
  const t = line.replace(/^[ \t\f]+/, '');
  if (t === '' || t.startsWith('#') || t.startsWith('!')) return null;
  const m = /^([^=:\s\\]+)/.exec(t);
  return m ? (m[1] ?? null) : null;
}

/** Java properties value unescaping (\uXXXX, \t, \n, \x -> x); control characters dropped. */
export function unescapeValue(raw: string): string {
  let out = '';
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i] ?? '';
    if (c !== '\\') {
      out += c;
      continue;
    }
    const n = raw[i + 1] ?? '';
    if (n === 'u' && /^[0-9a-fA-F]{4}$/.test(raw.slice(i + 2, i + 6))) {
      out += String.fromCharCode(Number.parseInt(raw.slice(i + 2, i + 6), 16));
      i += 5;
    } else {
      out += n === 't' ? '\t' : n === 'n' ? '\n' : n;
      i += 1;
    }
  }
  // eslint-disable-next-line no-control-regex
  return out.replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 400);
}

function valueOf(line: string): string {
  const t = line.replace(/^[ \t\f]+/, '');
  const m = /^[^=:\s\\]+[ \t\f]*[=:]?[ \t\f]*(.*)$/.exec(t);
  return unescapeValue(m?.[1] ?? '');
}

/** Escapes for a properties value: everything outside printable ASCII as \uXXXX. */
export function escapeValue(v: string): string {
  let out = '';
  for (const ch of v) {
    const code = ch.codePointAt(0) ?? 0;
    if (code >= 0x20 && code <= 0x7e) {
      out += ch;
      continue;
    }
    // UTF-16 units (astral characters become surrogate pairs, as Java expects).
    for (let i = 0; i < ch.length; i++) {
      out += `\\u${ch.charCodeAt(i).toString(16).padStart(4, '0')}`;
    }
  }
  return out;
}

export async function gameConfigRead(
  params: RpcParams<'game.config.read'>,
  ctx: ActionContext,
): Promise<GameConfigReadData> {
  for (const k of params.keys) {
    if (!serverPropertyKeySchema.safeParse(k).success)
      throw new ActionError('not_allowed', 'key not allowed');
  }
  const c = await resolveConfig(ctx.homelabRoot, params.gameId, params.file);
  const fh = await openConfig(c.file);
  if (!fh) return { exists: false, values: {} };
  let text: string;
  try {
    text = await readText(fh);
  } finally {
    await fh.close();
  }
  const wanted = new Set<string>(params.keys);
  const values: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    const k = lineKey(line);
    if (k === null || !wanted.has(k) || Object.hasOwn(values, k)) continue;
    values[k] = valueOf(line);
  }
  return { exists: true, values };
}

async function writeAll(fh: FileHandle, buf: Uint8Array): Promise<void> {
  let off = 0;
  while (off < buf.length) {
    const { bytesWritten } = await fh.write(buf, off, buf.length - off);
    off += bytesWritten;
  }
}

export async function gameConfigSet(
  params: RpcParams<'game.config.set'>,
  ctx: ActionContext,
): Promise<GameConfigSetData> {
  const entries = Object.entries(params.values);
  if (entries.length === 0 || entries.length > 20) {
    throw new ActionError('invalid_params', '1 to 20 keys');
  }
  for (const [k, v] of entries) {
    if (!serverPropertyKeySchema.safeParse(k).success) {
      throw new ActionError('not_allowed', 'key not allowed');
    }
    if (typeof v !== 'string' || !configValueSchema.safeParse(v).success) {
      throw new ActionError('invalid_params', `invalid value for ${k}`);
    }
  }
  const c = await resolveConfig(ctx.homelabRoot, params.gameId, params.file);
  const old = await openConfig(c.file);
  let text = '';
  let uid = c.dataUid;
  let gid = c.dataGid;
  let mode = 0o644;
  if (old) {
    try {
      const st = await old.stat();
      uid = st.uid;
      gid = st.gid;
      mode = st.mode & 0o666;
      text = await readText(old);
    } finally {
      await old.close();
    }
  }
  const pending = new Map(entries.map(([k, v]) => [k, `${k}=${escapeValue(v as string)}`]));
  const done = new Set<string>();
  const lines = text === '' ? [] : text.replace(/\r\n/g, '\n').split('\n');
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  const out: string[] = [];
  for (const line of lines) {
    const k = lineKey(line);
    if (k !== null && pending.has(k)) {
      // First line of the key gets the new value, later duplicates are dropped.
      if (!done.has(k)) out.push(pending.get(k) as string);
      done.add(k);
      continue;
    }
    out.push(line);
  }
  for (const [k, line] of pending) if (!done.has(k)) out.push(line);
  const body = Buffer.from(`${out.join('\n')}\n`, 'utf8');
  if (body.length > CONFIG_MAX_BYTES) throw new ActionError('failed', 'config too large', false);

  const tmp = path.join(c.data, `.cfg-${randomBytes(6).toString('hex')}.part`);
  if (!TEMP_RE.test(path.basename(tmp))) throw new ActionError('failed', 'temp name');
  const fh = await open(
    tmp,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
    0o600,
  );
  let renamed = false;
  try {
    await writeAll(fh, body);
    await fh.sync();
    // The image runs as the owner of data/: keep owner and mode (no-op without root).
    await fh.chown(uid, gid).catch(() => undefined);
    await fh.chmod(mode === 0 ? 0o644 : mode);
    await fh.close();
    await rename(tmp, c.file);
    renamed = true;
  } finally {
    await fh.close().catch(() => undefined);
    if (!renamed) await unlink(tmp).catch(() => undefined);
  }
  const written = entries.map(([k]) => k).sort();
  ctx.log.info('game config written', { game: params.gameId, file: params.file, keys: written });
  return { written };
}
