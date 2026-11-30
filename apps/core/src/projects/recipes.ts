import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PROJECT_DOCKERFILE_MAX, type ProjectConfig } from '@hz/shared';
import { checkCompose } from '../appstore/compose-check.js';
import { renderCompose, valueProblem } from '../appstore/render.js';
import { SAFE_TOKEN, type Recipe } from './detect.js';

/**
 * Fixed recipes of M28: the Dockerfile for node/python/static (from
 * templates/runtimes) and the compose file of a project's revision slots.
 *
 * Every compose file the core writes for a project passes the M21 check
 * (checkCompose, COMPOSE_FORBIDDEN): the generated one and the repository's own
 * (kind compose). Values never go inline: compose.yml references ${KEY}, the
 * values go into .env (single-quoted, valueProblem: no $, quotes, backslash or
 * control characters).
 */

const here = dirname(fileURLToPath(import.meta.url));
export const REPO_RUNTIME_TEMPLATES_DIR = resolve(here, '../../../../templates/runtimes');
export const IMAGE_RUNTIME_TEMPLATES_DIR = '/app/templates/runtimes';

export function runtimeTemplatesDir(override?: string, env = process.env): string {
  if (override !== undefined) return resolve(override);
  const raw = env.HZ_RUNTIME_TEMPLATES_DIR;
  if (raw !== undefined && raw !== '' && raw.startsWith('/') && !raw.includes('\0'))
    return resolve(raw);
  if (existsSync(IMAGE_RUNTIME_TEMPLATES_DIR)) return IMAGE_RUNTIME_TEMPLATES_DIR;
  return REPO_RUNTIME_TEMPLATES_DIR;
}

export type RuntimeTemplate = 'node' | 'python' | 'static' | 'static-build';
export type RuntimeTemplates = Record<RuntimeTemplate, string>;

export function loadRuntimeTemplates(dir: string): RuntimeTemplates {
  const read = (n: RuntimeTemplate) => readFileSync(join(dir, n, 'Dockerfile'), 'utf8');
  return {
    node: read('node'),
    python: read('python'),
    static: read('static'),
    'static-build': read('static-build'),
  };
}

export class RecipeError extends Error {
  constructor(readonly reason: string) {
    super(reason);
    this.name = 'RecipeError';
  }
}

/** A command as JSON exec form; every token must be SAFE_TOKEN. */
export function execForm(tokens: readonly string[] | null): string {
  if (!tokens || tokens.length === 0) throw new RecipeError('Kein Befehl');
  if (!tokens.every((t) => SAFE_TOKEN.test(t)))
    throw new RecipeError('Befehl mit ungültigen Zeichen');
  return JSON.stringify(tokens);
}

/**
 * Dockerfile for a recipe without own Dockerfile. Null for compose and dockerfile
 * (nothing generated). `port` is the container port (config).
 */
export function renderDockerfile(
  recipe: Recipe,
  config: Pick<ProjectConfig, 'kind' | 'containerPort' | 'worker'>,
  templates: RuntimeTemplates,
): string | null {
  const port = config.containerPort ?? 8080;
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new RecipeError('Ungültiger Port');
  let text: string;
  switch (config.kind) {
    case 'compose':
    case 'dockerfile':
      return null;
    case 'node':
      text = templates.node
        .replace('@@INSTALL@@', execForm(recipe.install))
        .replace('@@BUILD@@', recipe.buildCmd ? `RUN ${execForm(recipe.buildCmd)}` : '');
      text = text.replace('@@CMD@@', execForm(recipe.cmd));
      break;
    case 'python':
      text = templates.python
        .replace('@@INSTALL@@', execForm(recipe.install))
        .replace('@@CMD@@', execForm(recipe.cmd));
      break;
    case 'static': {
      const dir = recipe.staticDir ?? '.';
      if (!['.', 'public', 'dist', 'build', 'out'].includes(dir))
        throw new RecipeError('Ungültiger Ordner');
      if (recipe.staticBuild) {
        text = templates['static-build']
          .replace('@@INSTALL@@', execForm(recipe.install))
          .replace('@@BUILD@@', execForm(recipe.buildCmd))
          .replace('@@DIR@@', dir);
      } else {
        text = templates.static.replace('@@DIR@@', dir === '.' ? '.' : `${dir}/`);
      }
      break;
    }
  }
  text = text.replaceAll('@@PORT@@', String(port));
  if (text.includes('@@')) throw new RecipeError('Vorlage unvollständig');
  if (text.length > PROJECT_DOCKERFILE_MAX) throw new RecipeError('Dockerfile zu groß');
  return text;
}

export type Slot = 'a' | 'b';
export const otherSlot = (s: Slot): Slot => (s === 'a' ? 'b' : 'a');

export interface SlotRun {
  slot: Slot;
  image: string;
  /** Variables and secrets of this revision (already validated keys). */
  env: Record<string, string>;
}

export interface ComposeInput {
  appId: string;
  config: Pick<ProjectConfig, 'kind' | 'containerPort' | 'worker' | 'memoryMb'>;
  /** Slots to run (one or two). */
  slots: readonly SlotRun[];
}

const slotKey = (slot: Slot, key: string): string => `S_${slot.toUpperCase()}_${key}`;
const imageKey = (slot: Slot): string => `IMAGE_${slot.toUpperCase()}`;
const portKey = (slot: Slot): string => `PORT_${slot.toUpperCase()}`;

/** compose.yml for built kinds (dockerfile, node, python, static). */
export function renderSlotCompose(input: ComposeInput): string {
  const { config } = input;
  const generated = config.kind !== 'dockerfile';
  const lines = ['# Written by homelab-zentrale (Projekt). Do not edit.', 'services:'];
  for (const s of input.slots) {
    lines.push(
      `  app-${s.slot}:`,
      `    image: \${${imageKey(s.slot)}}`,
      `    container_name: \${APP_ID}-${s.slot}`,
      '    restart: unless-stopped',
      '    pull_policy: never',
      '    init: true',
      `    mem_limit: ${Math.trunc(config.memoryMb)}m`,
      '    pids_limit: 512',
    );
    if (generated) lines.push('    cap_drop: [ALL]');
    if (config.kind === 'static') lines.push('    read_only: true', '    tmpfs: [/tmp]');
    const env = Object.keys(s.env).sort();
    lines.push('    environment:');
    if (config.containerPort !== null && !config.worker)
      lines.push(`      PORT: "${config.containerPort}"`);
    lines.push('      TZ: ${TZ}');
    for (const k of env) lines.push(`      ${k}: \${${slotKey(s.slot, k)}}`);
    if (!config.worker && config.containerPort !== null) {
      lines.push('    ports:', `      - "\${BIND}:\${${portKey(s.slot)}}:${config.containerPort}"`);
    }
    if (config.kind !== 'static') lines.push('    volumes:', '      - data:/data');
  }
  if (config.kind !== 'static') lines.push('volumes:', '  data: {}');
  return `${lines.join('\n')}\n`;
}

export interface EnvInput {
  appId: string;
  bindIp: string;
  tz: string;
  ports: { a: number; b: number };
  slots: readonly SlotRun[];
}

function line(k: string, v: string, max = 4096): string {
  const p = valueProblem(v, max);
  // Never carries the value.
  if (p !== null) throw new RecipeError(`Wert für ${k} ${p}`);
  return `${k}='${v}'`;
}

/** .env for renderSlotCompose (mode 0600, written by compose.write). */
export function renderSlotEnv(input: EnvInput): string {
  const lines = ['# Written by homelab-zentrale. Contains secrets; do not edit or share.'];
  lines.push(line('APP_ID', input.appId), line('BIND', input.bindIp), line('TZ', input.tz));
  lines.push(line('PORT_A', String(input.ports.a)), line('PORT_B', String(input.ports.b)));
  for (const s of input.slots) {
    lines.push(line(imageKey(s.slot), s.image));
    for (const [k, v] of Object.entries(s.env).sort(([a], [b]) => a.localeCompare(b)))
      lines.push(line(slotKey(s.slot, k), v));
  }
  return `${lines.join('\n')}\n`;
}

/** .env for a repository compose file (kind compose): plain keys. */
export function renderRepoEnv(input: {
  appId: string;
  bindIp: string;
  tz: string;
  port: number;
  env: Record<string, string>;
}): string {
  const lines = ['# Written by homelab-zentrale. Contains secrets; do not edit or share.'];
  lines.push(line('APP_ID', input.appId), line('BIND', input.bindIp), line('TZ', input.tz));
  lines.push(line('PORT', String(input.port)));
  for (const [k, v] of Object.entries(input.env).sort(([a], [b]) => a.localeCompare(b)))
    lines.push(line(k, v));
  return `${lines.join('\n')}\n`;
}

/** M21 check of a generated compose file. Returns German problems (empty = safe). */
export function checkSlotCompose(
  text: string,
  appId: string,
  envKeys: readonly string[],
): string[] {
  const keys = new Set<string>(['APP_ID', 'BIND', 'TZ', 'PORT_A', 'PORT_B', 'IMAGE_A', 'IMAGE_B']);
  for (const k of envKeys) {
    keys.add(slotKey('a', k));
    keys.add(slotKey('b', k));
  }
  return checkCompose(text, {
    keys,
    portKeys: new Map([
      ['PORT_A', 'tcp'],
      ['PORT_B', 'tcp'],
    ]),
    appId,
  });
}

/** M21 check of the repository's compose file (kind compose), after labels were added. */
export function checkRepoCompose(
  text: string,
  appId: string,
  envKeys: readonly string[],
): string[] {
  const keys = new Set<string>(['APP_ID', 'BIND', 'TZ', 'PORT', ...envKeys]);
  return checkCompose(text, { keys, portKeys: new Map([['PORT', 'tcp']]), appId });
}

/** Adds homelab.app=<appId> to every service (renderCompose of M21). */
export function labelled(text: string, appId: string): string {
  return renderCompose(text, appId);
}
