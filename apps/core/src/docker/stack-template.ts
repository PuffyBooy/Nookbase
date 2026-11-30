import {
  APP_RESERVED_KEYS,
  appParamKeySchema,
  appTemplateMetaSchema,
  STACK_SECRET_PLACEHOLDER,
  type AppParam,
  type AppTemplateMeta,
  type StackRevision,
  type StackTemplateDraftResponse,
} from '@hz/shared';
import { isMap, isPair, isScalar, isSeq, parseDocument, type Document } from 'yaml';
import { checkTemplate } from '../appstore/templates.js';

/**
 * "Als Vorlage speichern" (M24): turns a stack revision into an M21 template draft.
 * The draft then goes through exactly the M21 safety check (checkTemplate); the web
 * saves it with POST /api/apps/templates, which checks it once more.
 *
 * Conversions: every `${VAR}` becomes a parameter (secret ones a generated password,
 * the others text with the .env value as default), every redacted value
 * (STACK_SECRET_PLACEHOLDER) a generated password, published ports
 * `[ip:]host:container[/proto]` become `${BIND}:${PORT_x}:container/proto`, relative
 * and absolute bind mounts become ./data/<name>, container_name becomes `${APP_ID}`
 * (or `${APP_ID}-<service>`), and the image of each service is the one it runs now.
 * Whatever the check still does not accept is listed as a problem.
 */

const VAR_RE = /\$\{([A-Za-z_][A-Za-z0-9_]*)(?:(?::?[-?+])[^}]*)?\}/g;
const RESERVED = new Set<string>(APP_RESERVED_KEYS);
const WEB_PORTS = new Set([80, 443, 3000, 8000, 8080, 8443, 9000]);

function templateId(project: string): string {
  let id = project
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 40)
    .replace(/-$/, '');
  if (id.length < 2) id = `stack-${id || 'x'}`;
  return id;
}

function paramKey(name: string): string | null {
  const k = name
    .toUpperCase()
    .replace(/[^A-Z0-9_]/g, '_')
    .slice(0, 40);
  return appParamKeySchema.safeParse(k).success ? k : null;
}

function safeDefault(v: string | null | undefined): string | undefined {
  if (v === null || v === undefined) return undefined;
  if (v.length > 200 || /[\n\r\0$]/.test(v)) return undefined;
  return v;
}

export interface DraftInput {
  project: string;
  serverName: string;
  arch: string | null;
  revision: StackRevision;
}

export function stackTemplateDraft(input: DraftInput): StackTemplateDraftResponse {
  const { revision: rev } = input;
  const problems: string[] = [];
  const params: AppParam[] = [];
  const keys = new Set<string>();
  const env = new Map((rev.env ?? []).map((e) => [e.key, e]));
  let secretN = 0;

  const addParam = (p: AppParam): void => {
    if (keys.has(p.key)) return;
    keys.add(p.key);
    params.push(p);
  };
  const password = (k: string): void =>
    addParam({ type: 'password', key: k, label: k, generate: true, minLength: 16 });

  /** `${VAR}` -> parameter; returns the rewritten text. */
  const rewriteVars = (text: string): string =>
    text.replace(VAR_RE, (whole, name: string) => {
      if (RESERVED.has(name)) return `\${${name}}`;
      const k = paramKey(name);
      if (!k) return whole;
      const e = env.get(name);
      if (e?.secret || /PASS|SECRET|TOKEN|KEY/i.test(name)) password(k);
      else {
        const def = safeDefault(e?.value);
        addParam({
          type: 'string',
          key: k,
          label: k,
          required: false,
          ...(def !== undefined ? { default: def } : {}),
        });
      }
      return `\${${k}}`;
    });

  const secretFor = (hint: string | null): string => {
    const k = (hint ? paramKey(hint) : null) ?? paramKey(`SECRET_${(secretN += 1)}`) ?? 'SECRET';
    password(k);
    return `\${${k}}`;
  };

  const file = rev.files[0];
  if (!file) {
    problems.push(
      rev.filesOmitted
        ? 'Compose-Datei zu groß für eine Vorlage'
        : 'Keine Compose-Datei gespeichert',
    );
  }
  if (rev.files.length > 1) {
    problems.push('Mehrere Compose-Dateien: nur die erste wird übernommen');
  }

  let compose = '';
  if (file) {
    const doc: Document = parseDocument(file.text);
    if (doc.errors.length > 0) {
      problems.push('Compose-Datei ist kein gültiges YAML');
    } else {
      convert(doc);
      compose = doc.toString();
    }
  }

  function convert(doc: Document): void {
    const services = doc.get('services');
    if (!isMap(services)) return;
    const portKeys = new Map<string, number>();
    let webSet = false;
    for (const [i, pair] of services.items.entries()) {
      const name = isScalar(pair.key) ? String(pair.key.value) : '';
      const svc = pair.value;
      if (!isMap(svc)) continue;
      const running = rev.override?.[name] ?? rev.services.find((s) => s.service === name)?.image;
      if (running) svc.set('image', running);
      if (svc.has('container_name')) {
        svc.set('container_name', i === 0 ? '${APP_ID}' : `\${APP_ID}-${name.toLowerCase()}`);
      }
      const ports = svc.get('ports');
      if (isSeq(ports)) {
        ports.items = ports.items.map((item) => {
          if (!isScalar(item)) return item;
          const m = /^(?:[^:]+:)?(\d{1,5}):(\d{1,5})(?:\/(tcp|udp))?$/.exec(String(item.value));
          if (!m) return item;
          const host = Number(m[1]);
          const container = Number(m[2]);
          const proto = (m[3] ?? 'tcp') as 'tcp' | 'udp';
          let k = `PORT_${container}${proto === 'udp' ? '_UDP' : ''}`;
          while (portKeys.has(k) && portKeys.get(k) !== host) k = `${k}_2`;
          portKeys.set(k, host);
          const web = !webSet && proto === 'tcp' && WEB_PORTS.has(container);
          if (web) webSet = true;
          addParam({
            type: 'port',
            key: k,
            label: `Port ${container}/${proto}`,
            default: host >= 1024 ? host : 8000 + host,
            protocol: proto,
            web,
          });
          return doc.createNode(`\${BIND}:\${${k}}:${container}/${proto}`);
        });
      }
      const volumes = svc.get('volumes');
      if (isSeq(volumes)) {
        volumes.items = volumes.items.map((item) => {
          if (!isScalar(item)) return item;
          const v = String(item.value);
          const [src, ...rest] = v.split(':');
          if (!src || !(src.startsWith('.') || src.startsWith('/'))) return item;
          if (/^\.\/data(?:\/|$)/.test(src)) return item;
          const base =
            src
              .split('/')
              .filter((s) => s && s !== '.' && s !== '..')
              .pop()
              ?.replace(/[^A-Za-z0-9_.-]/g, '-') ?? 'data';
          return doc.createNode([`./data/${base}`, ...rest].join(':'));
        });
      }
    }
    // Secrets and ${VAR} everywhere (environment, command, labels, ...).
    rewriteScalars(doc.contents, null);
  }

  function rewriteScalars(node: unknown, keyHint: string | null): void {
    if (isMap(node)) {
      for (const pair of node.items) {
        const k = isScalar(pair.key) ? String(pair.key.value) : null;
        if (isScalar(pair.value)) rewriteScalar(pair.value, k);
        else rewriteScalars(pair.value, k);
      }
    } else if (isSeq(node)) {
      for (const item of node.items) {
        if (isScalar(item)) rewriteScalar(item, keyHint);
        else rewriteScalars(item, keyHint);
      }
    } else if (isPair(node)) {
      rewriteScalars(node.value, keyHint);
    }
  }

  function rewriteScalar(s: { value: unknown }, keyHint: string | null): void {
    if (typeof s.value !== 'string') return;
    let v = s.value;
    if (v.includes(STACK_SECRET_PLACEHOLDER)) {
      const listKey = /^([A-Za-z_][A-Za-z0-9_]*)=/.exec(v)?.[1] ?? null;
      v = v.split(STACK_SECRET_PLACEHOLDER).join(secretFor(listKey ?? keyHint));
    }
    s.value = rewriteVars(v);
  }

  const firstImage = rev.services[0]?.image ?? '';
  const tag = /:([A-Za-z0-9_][A-Za-z0-9._-]{0,39})$/.exec(firstImage.split('@')[0] ?? '')?.[1];
  const arch = input.arch === 'arm64' || input.arch === 'aarch64' ? 'arm64' : 'amd64';
  const metaInput = {
    id: templateId(input.project),
    name: input.project.slice(0, 40),
    description: `Aus dem Stack ${input.project} auf ${input.serverName}`.slice(0, 300),
    category: 'werkzeuge',
    version: tag ?? 'lokal',
    arch: [arch],
    minRamMb: 256,
    params: params.slice(0, 30),
    hints: ['Aus einem laufenden Stack erstellt: Parameter und Ports vor dem Speichern prüfen.'],
  };
  if (params.length > 30) problems.push('Mehr als 30 Parameter');
  const parsed = appTemplateMetaSchema.safeParse(metaInput);
  const meta: AppTemplateMeta = parsed.success
    ? parsed.data
    : appTemplateMetaSchema.parse({ ...metaInput, params: [] });
  if (!parsed.success) problems.push('Parameter ließen sich nicht übernehmen');
  if (compose !== '') problems.push(...checkTemplate(meta, compose, 'custom').problems);
  return { meta, compose, problems: problems.slice(0, 60) };
}
