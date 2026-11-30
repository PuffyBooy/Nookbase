import { isAlias, parseDocument, stringify, visit } from 'yaml';
import {
  APP_COMPOSE_MAX_BYTES,
  appTemplateIdSchema,
  appTemplateMetaSchema,
  type AppCatalogSource,
  type AppCategory,
  type AppParam,
  type AppTemplateMeta,
} from '@hz/shared';
import { checkTemplate, trimChar } from './templates.js';

/**
 * M29: converts one app of a foreign catalog (CasaOS-AppStore, Umbrel-Apps) into
 * a template of ours and runs it through the SAME check as custom templates
 * (checkTemplate with source `catalog`: no exceptions ever). What does not pass
 * is kept with its German reason and shown greyed out; it can never be installed
 * (the install path checks again).
 *
 * Rewriting (never loosening a rule): every published port becomes
 * `${BIND}:${PORT_n}:<container port>` with a port parameter, bind sources below
 * the catalog's app folder go to ./data/, other host paths to ./data/host/…,
 * `$PUID`/`$PGID`/`$TZ`/`$AppID` become our placeholders, environment values of
 * keys that look like secrets become generated password parameters. Everything
 * the check refuses (Docker socket, privileged, cap_add, devices, host network,
 * /proc, other `$` variables) stays in the file, so the check names it.
 * Images must carry a fixed tag or digest (no latest).
 */

export interface ImportedApp {
  id: string;
  /** Folder of the app in the catalog. */
  path: string;
  meta: AppTemplateMeta;
  compose: string;
  /** German problems; empty = installable. */
  problems: string[];
}

type Json = null | boolean | number | string | Json[] | { [k: string]: Json };
type Obj = { [k: string]: Json };
const isObj = (v: Json | undefined): v is Obj =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

const MAX_TEXT = 300;
const SECRET_KEY_RE = /(PASS|PASSWORD|SECRET|TOKEN|APIKEY|API_KEY|_KEY)$/i;
const FLOATING_TAG = /^(latest|stable|edge|nightly|dev|develop|main|master|beta|rc)$/i;

/** Plain one-line text (no control characters), cut to `max`. */
function plain(v: Json | undefined, max: number): string {
  if (typeof v !== 'string') return '';
  return v
    .replace(/[\p{Cc}\p{Cf}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

/** Localized CasaOS text: de_DE, en_US, en_GB, or the first entry. */
function localized(v: Json | undefined, max: number): string {
  if (typeof v === 'string') return plain(v, max);
  if (!isObj(v)) return '';
  for (const k of ['de_DE', 'en_US', 'en_GB']) {
    const s = plain(v[k], max);
    if (s) return s;
  }
  for (const x of Object.values(v)) {
    const s = plain(x, max);
    if (s) return s;
  }
  return '';
}

/** Template id `<prefix>-<slug>` or null when nothing usable is left. */
export function importedId(prefix: string, name: string): string | null {
  const slug = trimChar(
    trimChar(
      name
        .slice(0, 200)
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-'),
      '-',
    ).slice(0, 40 - prefix.length - 1),
    '-',
    false,
  );
  const id = `${prefix}-${slug}`;
  return slug !== '' && appTemplateIdSchema.safeParse(id).success ? id : null;
}

const CATEGORY_MAP: readonly [RegExp, AppCategory][] = [
  [/download/i, 'automatik'],
  [/media|video|music|photo|gallery/i, 'medien'],
  [/cloud|file|sync|backup|storage|document/i, 'dateien'],
  [/develop|code/i, 'entwicklung'],
  [/network|dns|vpn|proxy/i, 'netzwerk'],
  [/home ?automation|smart ?home|iot/i, 'smarthome'],
  [/security|password|auth/i, 'sicherheit'],
  [/financ|money|crypto|bitcoin/i, 'finanzen'],
  [/chat|social|communication|messag/i, 'kommunikation'],
  [/monitor|analytic|dashboard/i, 'ueberwachung'],
  [/\bai\b|llm|machine learning/i, 'ki'],
  [/productiv|note|wiki|office/i, 'produktivitaet'],
  [/read|book|news|rss/i, 'wissen'],
];

function category(v: Json | undefined): AppCategory {
  const s = typeof v === 'string' ? v.slice(0, 60) : '';
  for (const [re, c] of CATEGORY_MAP) if (re.test(s)) return c;
  return 'werkzeuge';
}

/** "256M", "1G", "512m" -> MB, or null. */
function memoryMb(v: Json | undefined): number | null {
  const s = typeof v === 'number' ? String(v) : typeof v === 'string' ? v.trim() : '';
  const m = /^(\d{1,6})\s*([kKmMgG])?[bB]?$/.exec(s);
  if (!m?.[1]) return null;
  const n = Number(m[1]);
  const unit = (m[2] ?? '').toLowerCase();
  if (unit === 'g') return n * 1024;
  if (unit === 'm') return n;
  if (unit === 'k') return Math.ceil(n / 1024);
  return Math.ceil(n / (1024 * 1024));
}

/** Image problem (German) or null: needs a fixed tag or a digest. */
export function imageProblem(image: Json | undefined): string | null {
  if (typeof image !== 'string' || image.trim() === '') return 'Dienst ohne Image';
  if (image.includes('@sha256:')) return null;
  const last = image.slice(image.lastIndexOf('/') + 1);
  const colon = last.lastIndexOf(':');
  if (colon === -1) return `Image ${plain(image, 80)} ohne feste Version`;
  const tag = last.slice(colon + 1);
  if (FLOATING_TAG.test(tag) || !/\d/.test(tag))
    return `Image ${plain(image, 80)} ohne feste Version`;
  return null;
}

/** Parses untrusted YAML into plain data; refuses aliases and multiple documents. */
export function parseCatalogYaml(text: string): Json | null {
  if (Buffer.byteLength(text, 'utf8') > 256 * 1024) return null;
  let doc;
  try {
    doc = parseDocument(text, { merge: false, prettyErrors: false, uniqueKeys: true });
  } catch {
    return null;
  }
  if (doc.errors.length > 0) return null;
  let alias = false;
  visit(doc, {
    Alias() {
      alias = true;
      return visit.BREAK;
    },
    Node(_k, n) {
      if (isAlias(n)) alias = true;
      return undefined;
    },
  });
  if (alias) return null;
  try {
    return doc.toJS({ maxAliasCount: 0 }) as Json;
  } catch {
    return null;
  }
}

/** Replaces the catalog's own variables by ours; returns null for values with other `$`. */
function rewriteVars(s: string, vars: ReadonlyMap<string, string>): string {
  return s.replace(
    /\$\{([A-Za-z_][A-Za-z0-9_]{0,60})\}|\$([A-Za-z_][A-Za-z0-9_]{0,60})/g,
    (m, a, b) => {
      const name = (a ?? b) as string;
      return vars.get(name) ?? m;
    },
  );
}

const SEG_RE = /^[A-Za-z0-9_.-]{1,60}$/;

/** Host path -> ./data/… (below the app folder) or null when it cannot be mapped. */
function mapHostPath(src: string, appRoots: readonly string[]): string | null {
  for (const root of appRoots) {
    if (src === root || src.startsWith(`${root}/`)) {
      const rest = src.slice(root.length).replace(/^\/+/, '');
      const segs = rest === '' ? ['app'] : rest.split('/').filter((x) => x !== '');
      if (!segs.every((x) => SEG_RE.test(x) && x !== '.' && x !== '..')) return null;
      return `./data/${segs.join('/')}`;
    }
  }
  // Shared catalog folders (/DATA/Media, /DATA/Downloads): a folder of the app instead.
  const m = /^\/DATA\/([A-Za-z0-9_.-]{1,60})(?:\/(.*))?$/.exec(src);
  if (m?.[1] && m[1] !== 'AppData') {
    const segs = [m[1], ...(m[2] ?? '').split('/').filter((x) => x !== '')];
    if (!segs.every((x) => SEG_RE.test(x) && x !== '.' && x !== '..')) return null;
    return `./data/host/${segs.join('/').toLowerCase()}`;
  }
  return null;
}

interface ConvertCtx {
  params: AppParam[];
  problems: string[];
  vars: Map<string, string>;
  appRoots: string[];
  portIndex: number;
  usedHostPorts: Set<string>;
}

function hostPortDefault(ctx: ConvertCtx, published: number, proto: 'tcp' | 'udp'): number {
  let p = published >= 1024 && published <= 65535 ? published : 10000 + (published % 10000);
  while (ctx.usedHostPorts.has(`${proto}/${p}`) && p < 65535) p += 1;
  ctx.usedHostPorts.add(`${proto}/${p}`);
  return p;
}

function addPort(ctx: ConvertCtx, target: number, published: number, proto: 'tcp' | 'udp'): string {
  ctx.portIndex += 1;
  const key = `PORT_${ctx.portIndex}`;
  ctx.params.push({
    type: 'port',
    key,
    label: `Port ${target}/${proto}`,
    default: hostPortDefault(ctx, published, proto),
    protocol: proto,
    web: false,
  });
  return `\${BIND}:\${${key}}:${target}${proto === 'udp' ? '/udp' : ''}`;
}

/** Ports of one service -> our short form; returns the container ports in order. */
function convertPorts(ctx: ConvertCtx, v: Json | undefined): { list: string[]; targets: number[] } {
  const list: string[] = [];
  const targets: number[] = [];
  if (v === undefined || v === null) return { list, targets };
  if (!Array.isArray(v)) {
    ctx.problems.push('ports ist keine Liste');
    return { list, targets };
  }
  for (const p of v) {
    let target: number | null = null;
    let published: number | null = null;
    let proto: 'tcp' | 'udp' = 'tcp';
    if (typeof p === 'string' || typeof p === 'number') {
      const m = /^(?:[0-9.]+:)?(?:(\d{1,5}):)?(\d{1,5})(?:\/(tcp|udp))?$/.exec(String(p).trim());
      if (m?.[2]) {
        target = Number(m[2]);
        published = m[1] ? Number(m[1]) : target;
        proto = m[3] === 'udp' ? 'udp' : 'tcp';
      }
    } else if (isObj(p)) {
      const t = typeof p.target === 'string' ? Number(p.target) : p.target;
      const pub = typeof p.published === 'string' ? Number(p.published) : p.published;
      if (typeof t === 'number') target = t;
      published = typeof pub === 'number' ? pub : target;
      proto = p.protocol === 'udp' ? 'udp' : 'tcp';
    }
    if (
      target === null ||
      published === null ||
      !Number.isInteger(target) ||
      !Number.isInteger(published) ||
      target < 1 ||
      target > 65535
    ) {
      ctx.problems.push('Port-Eintrag nicht lesbar (Bereiche werden nicht übernommen)');
      continue;
    }
    list.push(addPort(ctx, target, published, proto));
    targets.push(target);
  }
  return { list, targets };
}

function convertVolumes(ctx: ConvertCtx, v: Json | undefined): Json[] | undefined {
  if (v === undefined || v === null) return undefined;
  if (!Array.isArray(v)) {
    ctx.problems.push('volumes ist keine Liste');
    return [];
  }
  const out: Json[] = [];
  for (const vol of v) {
    if (typeof vol === 'string') {
      const src = rewriteVars(vol.split(':')[0] ?? '', ctx.vars);
      const rest = vol.split(':').slice(1).join(':');
      if (src.startsWith('/')) {
        const mapped = mapHostPath(src, ctx.appRoots);
        // Unmapped host paths (/var/run/docker.sock, /dev, /proc …) stay: the check names them.
        out.push(mapped === null ? vol : `${mapped}:${rest}`);
      } else if (rest !== '' && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,60}$/.test(src)) {
        // Named volume (top-level volumes are not taken over): a folder of the app instead.
        out.push(`./data/vol-${src.toLowerCase()}:${rest}`);
      } else {
        out.push(vol);
      }
      continue;
    }
    if (
      isObj(vol) &&
      vol.type === 'volume' &&
      typeof vol.source === 'string' &&
      /^[A-Za-z0-9][A-Za-z0-9_.-]{0,60}$/.test(vol.source)
    ) {
      const copy: Obj = { type: 'bind', source: `./data/vol-${vol.source.toLowerCase()}` };
      if (vol.target !== undefined) copy.target = vol.target;
      out.push(copy);
      continue;
    }
    if (isObj(vol) && vol.type === 'bind' && typeof vol.source === 'string') {
      const src = rewriteVars(vol.source, ctx.vars);
      const mapped = src.startsWith('/') ? mapHostPath(src, ctx.appRoots) : null;
      const copy: Obj = { type: 'bind', source: mapped ?? vol.source };
      if (vol.target !== undefined) copy.target = vol.target;
      if (vol.read_only !== undefined) copy.read_only = vol.read_only;
      out.push(copy);
      continue;
    }
    out.push(vol);
  }
  return out;
}

function convertEnv(ctx: ConvertCtx, v: Json | undefined, service: string): Obj | undefined {
  if (v === undefined || v === null) return undefined;
  const pairs: [string, Json][] = [];
  if (Array.isArray(v)) {
    for (const item of v) {
      if (typeof item !== 'string') continue;
      const eq = item.indexOf('=');
      pairs.push(eq === -1 ? [item, ''] : [item.slice(0, eq), item.slice(eq + 1)]);
    }
  } else if (isObj(v)) {
    pairs.push(...Object.entries(v));
  }
  const out = new Map<string, Json>();
  for (const [rawKey, raw] of pairs) {
    const key = rawKey.trim();
    if (!/^[A-Za-z_][A-Za-z0-9_.-]{0,80}$/.test(key)) {
      ctx.problems.push(`Dienst „${service}“: ungültiger Umgebungsname`);
      continue;
    }
    const value = raw === null ? '' : typeof raw === 'object' ? '' : String(raw);
    const rewritten = rewriteVars(value, ctx.vars);
    if (SECRET_KEY_RE.test(key) && !rewritten.includes('$')) {
      const pkey = `P_${key.toUpperCase().replace(/[^A-Z0-9_]/g, '_')}`.slice(0, 40);
      if (!ctx.params.some((p) => p.key === pkey)) {
        ctx.params.push({
          type: 'password',
          key: pkey,
          label: `${key.slice(0, 60)} (erzeugt)`,
          generate: true,
          minLength: 12,
          charset: 'base64url',
        });
      }
      out.set(key, `\${${pkey}}`);
    } else {
      out.set(key, rewritten);
    }
  }
  return Object.fromEntries(out);
}

/** Service keys copied as they are (the check decides); everything Compose-unknown is dropped. */
const COPY_KEYS = new Set([
  'image',
  'command',
  'entrypoint',
  'user',
  'working_dir',
  'healthcheck',
  'depends_on',
  'shm_size',
  'tmpfs',
  'mem_limit',
  'cpu_shares',
  'stop_grace_period',
  'stop_signal',
  'init',
  'tty',
  'stdin_open',
  'ulimits',
  'sysctls',
  // Kept so that the check refuses them with their own reason.
  'privileged',
  'cap_add',
  'devices',
  'network_mode',
  'pid',
  'ipc',
  'security_opt',
  'build',
]);

function convertService(
  ctx: ConvertCtx,
  name: string,
  s: Json,
): { service: Obj; targets: number[]; image: Json | undefined } | null {
  if (!isObj(s)) {
    ctx.problems.push(`Dienst „${name}“ ist ungültig`);
    return null;
  }
  const out = new Map<string, Json>();
  for (const [k, v] of Object.entries(s)) {
    if (!COPY_KEYS.has(k)) continue;
    if (k === 'command' || k === 'entrypoint') {
      out.set(
        k,
        typeof v === 'string'
          ? rewriteVars(v, ctx.vars)
          : Array.isArray(v)
            ? v.map((x) => (typeof x === 'string' ? rewriteVars(x, ctx.vars) : x))
            : v,
      );
      continue;
    }
    if (k === 'network_mode' && v === 'bridge') continue;
    out.set(k, typeof v === 'string' ? rewriteVars(v, ctx.vars) : v);
  }
  out.set('restart', 'unless-stopped');
  const env = convertEnv(ctx, s.environment, name);
  if (env !== undefined) out.set('environment', env);
  const ports = convertPorts(ctx, s.ports);
  if (ports.list.length > 0) out.set('ports', ports.list);
  const vols = convertVolumes(ctx, s.volumes);
  if (vols !== undefined) out.set('volumes', vols);
  return { service: Object.fromEntries(out), targets: ports.targets, image: s.image };
}

function finish(
  src: AppCatalogSource,
  id: string,
  path: string,
  fields: {
    name: string;
    description: string;
    category: AppCategory;
    version: string;
    arch: ('amd64' | 'arm64')[];
    minRamMb: number;
    website?: string | undefined;
  },
  services: Map<string, Obj>,
  ctx: ConvertCtx,
): ImportedApp {
  const compose = stringify(
    { services: Object.fromEntries(services) },
    { aliasDuplicateObjects: false },
  );
  const problems = [...ctx.problems];
  if (fields.arch.length === 0) problems.push('Läuft weder auf amd64 noch auf arm64');
  if (Buffer.byteLength(compose, 'utf8') > APP_COMPOSE_MAX_BYTES)
    problems.push('Compose-Datei zu groß');
  const raw = {
    id,
    name: fields.name || id,
    description: fields.description || `App aus ${src.name}`,
    category: fields.category,
    version: fields.version || 'unbekannt',
    ...(fields.website ? { website: fields.website } : {}),
    arch: fields.arch.length > 0 ? fields.arch : ['amd64'],
    minRamMb: Math.min(65_536, Math.max(64, fields.minRamMb)),
    params: ctx.params.slice(0, 30),
    hints: [
      `Importiert aus ${src.name} (${src.license}). Vorschau prüfen, bevor die App installiert wird.`,
    ],
    keywords: [],
    steps: [],
    related: [],
    exceptions: [],
  };
  if (ctx.params.length > 30) problems.push('Zu viele Parameter');
  const parsed = appTemplateMetaSchema.safeParse(raw);
  if (!parsed.success) {
    // Shown greyed out with the reason; never installable.
    const fallback = appTemplateMetaSchema.parse({
      id,
      name: id.slice(0, 40),
      description: `App aus ${src.name}`,
      category: 'werkzeuge',
      version: 'unbekannt',
      arch: ['amd64'],
      minRamMb: 256,
      params: [],
    });
    return {
      id,
      path,
      meta: fallback,
      compose,
      problems: ['Metadaten passen nicht zu den Regeln der Zentrale', ...problems].slice(0, 20),
    };
  }
  const check = checkTemplate(parsed.data, compose, 'catalog');
  return {
    id,
    path,
    meta: parsed.data,
    compose,
    problems: [...new Set([...problems, ...friendly(check.problems)])].slice(0, 20),
  };
}

/** German problems of the check, the most common ones first and plainer. */
function friendly(problems: readonly string[]): string[] {
  const out: string[] = [];
  if (problems.some((p) => /docker\.sock/i.test(p))) out.push('Braucht den Docker-Socket');
  if (problems.some((p) => /privileged/.test(p))) out.push('Braucht privileged');
  if (problems.some((p) => /network_mode/.test(p))) out.push('Braucht das Host-Netzwerk');
  if (problems.some((p) => /devices/.test(p))) out.push('Braucht Geräte des Servers');
  if (problems.some((p) => /cap_add/.test(p))) out.push('Braucht zusätzliche Rechte (cap_add)');
  if (problems.some((p) => /sysctls/.test(p))) out.push('Braucht Kernel-Einstellungen (sysctls)');
  return [...out, ...problems];
}

function webPort(ctx: ConvertCtx, preferred: number | null): void {
  const ports = ctx.params.filter(
    (p): p is Extract<AppParam, { type: 'port' }> => p.type === 'port',
  );
  const pick =
    (preferred !== null ? ports.find((p) => p.default === preferred) : undefined) ??
    ports.find((p) => p.protocol === 'tcp');
  if (pick) pick.web = true;
}

function archOf(v: Json | undefined): ('amd64' | 'arm64')[] {
  const list = Array.isArray(v) ? v : [];
  const out: ('amd64' | 'arm64')[] = [];
  if (list.includes('amd64')) out.push('amd64');
  if (list.includes('arm64')) out.push('arm64');
  return out;
}

const httpsUrl = (v: Json | undefined): string | undefined => {
  if (typeof v !== 'string' || v.length > 200) return undefined;
  try {
    const u = new URL(v);
    return u.protocol === 'https:' && u.username === '' && u.password === '' ? u.href : undefined;
  } catch {
    return undefined;
  }
};

/** One CasaOS app: Apps/<Name>/docker-compose.yml. */
export function convertCasaos(
  src: AppCatalogSource,
  folder: string,
  text: string,
): ImportedApp | null {
  const id = importedId(src.prefix, folder);
  if (id === null) return null;
  const path = `Apps/${folder}`;
  const ctx: ConvertCtx = {
    params: [],
    problems: [],
    vars: new Map([
      ['AppID', '${APP_ID}'],
      ['PUID', '${PUID}'],
      ['PGID', '${PGID}'],
      ['TZ', '${TZ}'],
    ]),
    appRoots: [],
    portIndex: 0,
    usedHostPorts: new Set(),
  };
  const tree = parseCatalogYaml(text);
  if (!isObj(tree) || !isObj(tree.services)) {
    return finish(src, id, path, emptyFields(folder), new Map(), {
      ...ctx,
      problems: ['Compose-Datei nicht lesbar'],
    });
  }
  ctx.appRoots.push('/DATA/AppData/${APP_ID}', `/DATA/AppData/${folder.toLowerCase()}`);
  const x = isObj(tree['x-casaos']) ? tree['x-casaos'] : {};
  const services = new Map<string, Obj>();
  let minRam = 0;
  let version = plain(x.version, 40);
  for (const [name, s] of Object.entries(tree.services)) {
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,62}$/.test(name)) {
      ctx.problems.push('ungültiger Dienstname');
      continue;
    }
    const r = convertService(ctx, name, s);
    if (!r) continue;
    const prob = imageProblem(r.image);
    if (prob) ctx.problems.push(prob);
    if (!version && typeof r.image === 'string')
      version = r.image.split(':').pop()?.slice(0, 40) ?? '';
    const sObj = s as Obj;
    const deploy =
      isObj(sObj.deploy) && isObj(sObj.deploy.resources) ? sObj.deploy.resources : null;
    const res = deploy && isObj(deploy.reservations) ? memoryMb(deploy.reservations.memory) : null;
    minRam += res ?? 128;
    services.set(name, r.service);
  }
  const portMap = typeof x.port_map === 'string' ? Number(x.port_map) : null;
  webPort(ctx, Number.isInteger(portMap) ? portMap : null);
  return finish(
    src,
    id,
    path,
    {
      name: localized(x.title, 40) || folder.slice(0, 40),
      description: localized(x.tagline, MAX_TEXT) || localized(x.description, MAX_TEXT),
      category: category(x.category),
      version,
      arch: archOf(x.architectures),
      minRamMb: minRam || 256,
      website: httpsUrl(x.website),
    },
    services,
    ctx,
  );
}

function emptyFields(folder: string) {
  return {
    name: folder.slice(0, 40),
    description: '',
    category: 'werkzeuge' as AppCategory,
    version: '',
    arch: ['amd64' as const],
    minRamMb: 256,
  };
}

/** One Umbrel app: <app>/umbrel-app.yml + <app>/docker-compose.yml. */
export function convertUmbrel(
  src: AppCatalogSource,
  folder: string,
  manifestText: string,
  composeText: string,
): ImportedApp | null {
  const id = importedId(src.prefix, folder);
  if (id === null) return null;
  const ctx: ConvertCtx = {
    params: [],
    problems: [],
    vars: new Map([
      ['APP_DATA_DIR', '/umbrel-app'],
      ['TZ', '${TZ}'],
    ]),
    appRoots: ['/umbrel-app'],
    portIndex: 0,
    usedHostPorts: new Set(),
  };
  const manifest = parseCatalogYaml(manifestText);
  const tree = parseCatalogYaml(composeText);
  if (!isObj(manifest) || !isObj(tree) || !isObj(tree.services)) {
    return finish(src, id, folder, emptyFields(folder), new Map(), {
      ...ctx,
      problems: ['Umbrel-Dateien nicht lesbar'],
    });
  }
  // Generated secrets of Umbrel become our generated passwords.
  for (const v of ['APP_PASSWORD', 'APP_SEED']) {
    const key = `P_${v}`;
    ctx.params.push({
      type: 'password',
      key,
      label: `${v} (erzeugt)`,
      generate: true,
      minLength: 24,
      charset: 'base64url',
    });
    ctx.vars.set(v, `\${${key}}`);
  }
  const services = new Map<string, Obj>();
  let proxyHost: string | null = null;
  let proxyPort: number | null = null;
  for (const [name, s] of Object.entries(tree.services)) {
    if (name === 'app_proxy') {
      const env = isObj(s) && isObj(s.environment) ? s.environment : {};
      proxyHost = typeof env.APP_HOST === 'string' ? env.APP_HOST : null;
      const p = typeof env.APP_PORT === 'string' ? Number(env.APP_PORT) : env.APP_PORT;
      proxyPort = typeof p === 'number' && Number.isInteger(p) ? p : null;
      continue;
    }
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,62}$/.test(name)) {
      ctx.problems.push('ungültiger Dienstname');
      continue;
    }
    const r = convertService(ctx, name, s);
    if (!r) continue;
    const prob = imageProblem(r.image);
    if (prob) ctx.problems.push(prob);
    services.set(name, r.service);
  }
  // app_proxy pointed at <folder>_<service>_1:<port>: publish that port on the service instead.
  let target = proxyHost ?? '';
  if (target.startsWith(`${folder}_`)) target = target.slice(folder.length + 1);
  target = target.replace(/_\d{1,3}$/, '');
  const manifestPort = typeof manifest.port === 'number' ? manifest.port : null;
  if (target && proxyPort && services.has(target) && manifestPort !== null) {
    const s = services.get(target) as Obj;
    const ports = Array.isArray(s.ports) ? [...s.ports] : [];
    ports.push(addPort(ctx, proxyPort, manifestPort, 'tcp'));
    services.set(target, { ...s, ports });
  }
  webPort(ctx, manifestPort);
  return finish(
    src,
    id,
    folder,
    {
      name: plain(manifest.name, 40) || folder.slice(0, 40),
      description: plain(manifest.tagline, MAX_TEXT) || plain(manifest.description, MAX_TEXT),
      category: category(manifest.category),
      version: plain(manifest.version, 40),
      arch: ['amd64', 'arm64'],
      minRamMb: 256,
      website: httpsUrl(manifest.website),
    },
    services,
    ctx,
  );
}
