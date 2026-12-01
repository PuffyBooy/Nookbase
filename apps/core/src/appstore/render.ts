import { randomBytes } from 'node:crypto';
import { isMap, isScalar, isSeq, parseDocument } from 'yaml';
import {
  appIdSchema,
  PEM_KEY_BEGIN,
  PEM_KEY_END,
  type AppParam,
  type AppTemplateMeta,
} from '@hz/shared';

/**
 * Rendering of a stack template: parameter values are checked per type and go
 * into .env (single-quoted, so Compose never interpolates or strips them);
 * compose.yml keeps its `${KEY}` placeholders and only gets the label
 * `homelab.app=<appId>` on every service.
 */

export type ParamValue = string | number | boolean;

/** Length of a generated password (URL-safe characters). */
export const GENERATED_PASSWORD_LENGTH = 24;
export const PUID = 1000;
export const PGID = 1000;
export const PASSWORD_MASK = '••••••';

/** 24 random URL-safe characters (crypto.randomBytes, base64url). */
export function generatePassword(length: number = GENERATED_PASSWORD_LENGTH): string {
  return randomBytes(Math.ceil((length * 3) / 4) + 3)
    .toString('base64url')
    .slice(0, length);
}

/**
 * Why a text value cannot be written (German, without the value), or null.
 * .env values are single-quoted: no `'`, no backslash (Compose would read `\'`
 * as an escaped quote), no `$`, no control or format characters (newlines,
 * NUL, bidi marks).
 */
export function valueProblem(v: string, maxLength = 200): string | null {
  if (v.length > maxLength) return 'ist zu lang';
  if (/[\p{Cc}\p{Cf}]/u.test(v)) return 'enthält Steuerzeichen oder Zeilenumbrüche';
  if (v.includes('$')) return 'darf kein $ enthalten';
  if (v.includes("'") || v.includes('\\')) return "darf kein ' und keinen Backslash enthalten";
  return null;
}

/** Pasted multi-line secret: CRLF -> LF, trimmed, no empty lines at the ends. */
export function normalizeMultiline(v: string): string {
  return v.replace(/\r\n?/g, '\n').trim();
}

const PEM_RE = new RegExp(
  `^${PEM_KEY_BEGIN}\\n((?:[A-Za-z0-9+/]{1,76}\\n){1,150}?[A-Za-z0-9+/]{0,76}={0,2})\\n?${PEM_KEY_END}$`,
);

/**
 * Body of a PKCS#8 PEM key (`multiline` password) as one base64 line, or null.
 * Only base64 characters ever reach .env; the app rebuilds the PEM from it
 * (Firefly Data Importer: a base64 key is wrapped as BEGIN PRIVATE KEY).
 */
export function pemBody(v: string): string | null {
  const m = PEM_RE.exec(normalizeMultiline(v).replace(/\n+/g, '\n'));
  if (!m) return null;
  const body = (m[1] ?? '').replace(/\n/g, '');
  return body.length >= 64 && /^[A-Za-z0-9+/]+={0,2}$/.test(body) ? body : null;
}

/** valueProblem for a password value (longer limit, charset, PEM for multiline). */
export function secretProblem(
  v: string,
  p: {
    maxLength?: number | undefined;
    multiline?: boolean | undefined;
    charset?: 'base64url' | undefined;
  },
): string | null {
  const max = p.maxLength ?? 200;
  if (v.length > max) return 'ist zu lang';
  if (p.multiline === true) {
    return pemBody(v) === null
      ? 'muss ein privater Schlüssel im PEM-Format sein (BEGIN PRIVATE KEY)'
      : null;
  }
  if (p.charset === 'base64url' && !/^[A-Za-z0-9_-]*$/.test(v)) {
    return 'darf nur Buchstaben, Ziffern, - und _ enthalten';
  }
  return valueProblem(v, max);
}

export interface ResolvedPort {
  key: string;
  port: number;
  protocol: 'tcp' | 'udp';
  label: string;
  web: boolean;
}

export interface ResolvedValues {
  /** Non-secret values (stored in params_json, shown in the API). */
  values: Record<string, ParamValue>;
  /** Password values (stored encrypted, only in .env and GET .../secrets). */
  secrets: Record<string, string>;
  ports: ResolvedPort[];
}

export interface ResolveResult {
  resolved: ResolvedValues;
  problems: string[];
}

function resolveOne(
  p: AppParam,
  has: boolean,
  input: ParamValue | undefined,
  prev: ParamValue | undefined,
  generate: (length?: number) => string,
  lowPorts: ReadonlySet<number>,
): { value?: ParamValue; problem?: string } {
  const label = `„${p.label}“`;
  switch (p.type) {
    case 'string': {
      const v = has ? input : (prev ?? p.default ?? '');
      if (typeof v !== 'string') return { problem: `${label}: muss Text sein` };
      const prob = valueProblem(v);
      if (prob) return { problem: `${label} ${prob}` };
      if (v === '' && p.required) return { problem: `${label}: Pflichtfeld` };
      if (v !== '' && p.pattern !== undefined) {
        let re: RegExp;
        try {
          re = new RegExp(`^(?:${p.pattern})$`, 'u');
        } catch {
          return { problem: `${label}: ungültiges Muster in der Vorlage` };
        }
        if (!re.test(v)) return { problem: `${label}: Format passt nicht` };
      }
      return { value: v };
    }
    case 'password': {
      // An empty input keeps the stored secret (PUT .../params).
      let v = has && input !== '' ? input : prev;
      if (v === undefined || v === '') {
        if (p.optional === true && (!p.generate || p.multiline === true)) return { value: '' };
        if (!p.generate || p.multiline === true) return { problem: `${label}: Pflichtfeld` };
        v = generate(p.length ?? Math.max(GENERATED_PASSWORD_LENGTH, p.minLength));
      }
      if (typeof v !== 'string') return { problem: `${label}: muss Text sein` };
      if (p.multiline === true) v = normalizeMultiline(v);
      const prob = secretProblem(v, p);
      if (prob) return { problem: `${label} ${prob}` };
      if (p.multiline !== true && /\s/u.test(v))
        return { problem: `${label} darf keine Leerzeichen enthalten` };
      if ([...v].length < p.minLength)
        return { problem: `${label}: mindestens ${p.minLength} Zeichen` };
      if (p.length !== undefined && [...v].length !== p.length)
        return { problem: `${label}: genau ${p.length} Zeichen` };
      return { value: v };
    }
    case 'port': {
      if (p.fixed) {
        if (has && input !== p.default) return { problem: `${label}: fest auf ${p.default}` };
        return { value: p.default };
      }
      const v = has ? input : (prev ?? p.default);
      // Below 1024 only the ports of a low_port exception (built-in templates, M29).
      if (
        typeof v !== 'number' ||
        !Number.isInteger(v) ||
        v > 65535 ||
        (v < 1024 && !lowPorts.has(v))
      ) {
        return { problem: `${label}: Port von 1024 bis 65535` };
      }
      return { value: v };
    }
    case 'number': {
      const v = has ? input : (prev ?? p.default);
      if (typeof v !== 'number' || !Number.isInteger(v))
        return { problem: `${label}: muss eine Zahl sein` };
      if (v < p.min || v > p.max) return { problem: `${label}: von ${p.min} bis ${p.max}` };
      return { value: v };
    }
    case 'select': {
      const v = has ? input : (prev ?? p.default);
      if (typeof v !== 'string' || !p.options.some((o) => o.value === v)) {
        return { problem: `${label}: keine gültige Auswahl` };
      }
      return { value: v };
    }
    case 'bool': {
      const v = has ? input : (prev ?? p.default);
      if (typeof v !== 'boolean') return { problem: `${label}: muss Ja oder Nein sein` };
      return { value: v };
    }
  }
}

/**
 * Checks `input` against the template parameters. Missing keys take `previous`
 * (update) or the default; empty passwords with `generate` get a new one.
 */
export function resolveValues(
  meta: AppTemplateMeta,
  input: Readonly<Record<string, ParamValue>>,
  previous: { values: Record<string, ParamValue>; secrets: Record<string, string> } = {
    values: {},
    secrets: {},
  },
  generate: (length?: number) => string = generatePassword,
  lowPorts: ReadonlySet<number> = new Set(),
): ResolveResult {
  const problems: string[] = [];
  const known = new Set(meta.params.map((p) => p.key));
  for (const k of Object.keys(input)) {
    if (!known.has(k)) {
      problems.push('Unbekannter Parameter');
      break;
    }
  }
  const resolved: ResolvedValues = { values: {}, secrets: {}, ports: [] };
  for (const p of meta.params) {
    const has = Object.hasOwn(input, p.key);
    const prev = p.type === 'password' ? previous.secrets[p.key] : previous.values[p.key];
    const r = resolveOne(p, has, has ? input[p.key] : undefined, prev, generate, lowPorts);
    if (r.problem !== undefined) {
      problems.push(r.problem);
      continue;
    }
    if (r.value === undefined) continue;
    if (p.type === 'password') resolved.secrets[p.key] = String(r.value);
    else resolved.values[p.key] = r.value;
    if (p.type === 'port' && typeof r.value === 'number') {
      resolved.ports.push({
        key: p.key,
        port: r.value,
        protocol: p.protocol,
        label: p.label,
        web: p.web,
      });
    }
  }
  const seen = new Set<string>();
  for (const p of resolved.ports) {
    const k = `${p.protocol}/${p.port}`;
    if (seen.has(k)) problems.push(`Port ${p.port}/${p.protocol} ist doppelt vergeben`);
    seen.add(k);
  }
  return { resolved, problems };
}

export interface EnvContext {
  appId: string;
  appDir: string;
  bindIp: string;
  tz: string;
}

/** Thrown when a value cannot be written (never carries the value). */
export class RenderError extends Error {
  constructor(readonly key: string) {
    super(`${key}: value cannot be written`);
    this.name = 'RenderError';
  }
}

/**
 * .env of the app folder (mode 0600, written by the agent): core values first,
 * then every parameter, `KEY='value'` per line. `mask` replaces passwords
 * (preview).
 */
export function renderEnv(
  meta: AppTemplateMeta,
  ctx: EnvContext,
  r: ResolvedValues,
  mask = false,
): string {
  const lines = ['# Written by homelab-zentrale. Contains secrets; do not edit or share.'];
  const add = (
    k: string,
    v: ParamValue,
    secret?: {
      maxLength?: number | undefined;
      multiline?: boolean | undefined;
      charset?: 'base64url' | undefined;
    },
  ): void => {
    const text = String(v);
    // An optional key that was not pasted yet (resolveValues already refused a
    // required one) is written empty; an empty value is no PEM key (2026-12-01).
    if (secret?.multiline === true && text === '') {
      lines.push(`${k}=''`);
      return;
    }
    // Defense in depth: values were validated, but never write anything unsafe.
    if (secret ? secretProblem(text, secret) !== null : valueProblem(text) !== null) {
      throw new RenderError(k);
    }
    const out = secret?.multiline === true ? pemBody(text) : text;
    if (out === null) throw new RenderError(k);
    lines.push(`${k}='${out}'`);
  };
  if (!appIdSchema.safeParse(ctx.appId).success) throw new RenderError('APP_ID');
  add('APP_ID', ctx.appId);
  add('APP_DIR', ctx.appDir);
  add('BIND', ctx.bindIp);
  add('TZ', ctx.tz);
  add('PUID', PUID);
  add('PGID', PGID);
  for (const p of meta.params) {
    if (p.type === 'password') {
      const v = r.secrets[p.key];
      if (v !== undefined) {
        add(p.key, mask ? PASSWORD_MASK : v, {
          maxLength: p.maxLength,
          multiline: mask ? undefined : p.multiline,
          charset: mask ? undefined : p.charset,
        });
      }
    } else {
      const v = r.values[p.key];
      if (v !== undefined) add(p.key, v);
    }
  }
  return `${lines.join('\n')}\n`;
}

/**
 * compose.yml as written to the server: the template with `homelab.app=<appId>`
 * on every service. Throws RenderError when the file has no services map (the
 * safety check refuses such files before).
 */
export function renderCompose(compose: string, appId: string): string {
  if (!appIdSchema.safeParse(appId).success) throw new RenderError('APP_ID');
  const doc = parseDocument(compose, { merge: false, uniqueKeys: true, version: '1.2' });
  if (doc.errors.length > 0) throw new RenderError('compose');
  const services = doc.get('services', true);
  if (!isMap(services)) throw new RenderError('services');
  for (const item of services.items) {
    const svc = item.value;
    if (!isMap(svc)) throw new RenderError('services');
    const labels = svc.get('labels', true);
    if (labels === undefined || labels === null || (isScalar(labels) && labels.value === null)) {
      svc.set('labels', doc.createNode({ 'homelab.app': appId }));
    } else if (isMap(labels)) {
      labels.set('homelab.app', appId);
    } else if (isSeq(labels)) {
      labels.add(doc.createNode(`homelab.app=${appId}`));
    } else {
      throw new RenderError('labels');
    }
  }
  return doc.toString({ lineWidth: 0 });
}
