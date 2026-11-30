import type {
  PackageManager,
  ProjectDetection,
  ProjectInspectData,
  ProjectKind,
  PythonFramework,
} from '@hz/shared';

/**
 * M28 detection with fixed rules (no AI involved), in this order:
 * compose file -> Compose; Dockerfile -> build it; package.json -> Node;
 * requirements.txt / pyproject.toml -> Python; index.html (root, public/, dist/) -> static.
 *
 * Repository content is only data here: it picks one of the fixed recipes and,
 * for a few values (a Python module name, a Procfile command, package.json `main`),
 * becomes an exec-form argument of the generated Dockerfile's CMD after passing
 * SAFE_TOKEN. Nothing from the repository ever reaches a shell of the core or the
 * agent, and nothing becomes part of a `docker build` argument list.
 */

export const COMPOSE_FILES = [
  'compose.yml',
  'compose.yaml',
  'docker-compose.yml',
  'docker-compose.yaml',
] as const;

/** One argument of an exec-form CMD taken from the repository. */
export const SAFE_TOKEN = /^[A-Za-z0-9_.:=/@%+,-]{1,200}$/;
const MODULE_RE = /^[A-Za-z_][A-Za-z0-9_]{0,60}$/;
const MAX_CMD_TOKENS = 24;

export const DEFAULT_PORTS = { node: 3000, python: 8000, static: 8080, dockerfile: 8080 } as const;

/** Everything the recipe needs besides the user's config. */
export interface Recipe {
  detection: ProjectDetection;
  /** compose kind: the repository's compose file name. */
  composeFile: (typeof COMPOSE_FILES)[number] | null;
  /** node/python: install command (fixed recipe). */
  install: string[] | null;
  /** node: run the build script. */
  buildCmd: string[] | null;
  /** node/python: CMD (exec form). */
  cmd: string[] | null;
  /** static: folder copied to the web server (".", "public", "dist", "build", "out"). */
  staticDir: '.' | 'public' | 'dist' | 'build' | 'out' | null;
  /** static: built with Node first (package.json build script, no start). */
  staticBuild: boolean;
  /** Problems that block a deploy (German). */
  problems: string[];
}

function parseJsonObject(text: string | undefined): Record<string, unknown> | null {
  if (text === undefined) return null;
  try {
    const v = JSON.parse(text) as unknown;
    return v !== null && typeof v === 'object' && !Array.isArray(v)
      ? (v as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function stringMap(v: unknown): Record<string, string> {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return {};
  const out: Record<string, string> = {};
  for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
    if (typeof x === 'string') out[k] = x;
  }
  return out;
}

/** Splits a command into tokens; null if any token is not SAFE_TOKEN (quotes, $, ;, |, …). */
export function safeTokens(command: string, port: number): string[] | null {
  const tokens = command
    .trim()
    .split(/[ \t]+/)
    .filter((t) => t !== '')
    .map((t) => t.replace(/\$\{PORT\}|\$PORT/g, String(port)));
  if (tokens.length === 0 || tokens.length > MAX_CMD_TOKENS) return null;
  return tokens.every((t) => SAFE_TOKEN.test(t)) ? tokens : null;
}

function has(data: ProjectInspectData, name: string, type: 'file' | 'dir' = 'file'): boolean {
  return data.entries.some((e) => e.name === name && e.type === type);
}

const NODE_WEB_DEPS = [
  'express',
  'fastify',
  'koa',
  'hono',
  'next',
  'nuxt',
  '@nestjs/core',
  '@sveltejs/kit',
  '@remix-run/serve',
  'astro',
  'http-server',
  'serve',
];
const NODE_BOT_DEPS = [
  'discord.js',
  'telegraf',
  'grammy',
  'node-telegram-bot-api',
  'eris',
  'oceanic.js',
];

function packageManager(data: ProjectInspectData): PackageManager {
  if (has(data, 'pnpm-lock.yaml')) return 'pnpm';
  if (has(data, 'yarn.lock')) return 'yarn';
  return 'npm';
}

function installCmd(pm: PackageManager, data: ProjectInspectData): string[] {
  switch (pm) {
    case 'pnpm':
      return ['pnpm', 'install', '--frozen-lockfile'];
    case 'yarn':
      return ['yarn', 'install', '--frozen-lockfile'];
    case 'npm':
      return has(data, 'package-lock.json') ? ['npm', 'ci'] : ['npm', 'install'];
  }
}

const runScript = (pm: PackageManager, script: string): string[] =>
  pm === 'npm' ? ['npm', 'run', script] : [pm, 'run', script];

function base(kind: ProjectKind): Recipe {
  return {
    detection: {
      kind,
      worker: false,
      containerPort: null,
      packageManager: null,
      build: false,
      start: null,
      framework: null,
      reasons: [],
      warnings: [],
    },
    composeFile: null,
    install: null,
    buildCmd: null,
    cmd: null,
    staticDir: null,
    staticBuild: false,
    problems: [],
  };
}

function detectNode(data: ProjectInspectData): Recipe {
  const r = base('node');
  const d = r.detection;
  d.reasons.push('package.json gefunden');
  const pkg = parseJsonObject(data.files['package.json']);
  if (!pkg) {
    r.problems.push('package.json ist kein gültiges JSON');
    return r;
  }
  const scripts = stringMap(pkg.scripts);
  const deps = { ...stringMap(pkg.dependencies), ...stringMap(pkg.devDependencies) };
  const pm = packageManager(data);
  d.packageManager = pm;
  d.reasons.push(`Paketmanager ${pm} (${pm === 'npm' ? 'Standard' : 'Lock-Datei'})`);
  r.install = installCmd(pm, data);
  d.build = typeof scripts.build === 'string';
  if (d.build) r.buildCmd = runScript(pm, 'build');

  if (scripts.start === undefined && d.build) {
    // A front end that is only built (Vite, CRA, Next export): serve the output statically.
    const out = /react-scripts/.test(scripts.build ?? '')
      ? 'build'
      : /next\s+build/.test(scripts.build ?? '')
        ? 'out'
        : 'dist';
    const s = base('static');
    s.detection.reasons.push(
      'package.json mit Build-Skript, aber ohne Start-Skript',
      `statische Seite aus ${out}/ nach dem Build`,
    );
    s.detection.packageManager = pm;
    s.detection.build = true;
    s.detection.containerPort = DEFAULT_PORTS.static;
    s.detection.start = 'Webserver (Caddy)';
    s.install = r.install;
    s.buildCmd = r.buildCmd;
    s.staticDir = out;
    s.staticBuild = true;
    return s;
  }

  if (typeof scripts.start === 'string') {
    r.cmd = runScript(pm, 'start');
    d.start = r.cmd.join(' ');
    d.reasons.push('Start aus scripts.start');
  } else if (typeof pkg.main === 'string' && SAFE_TOKEN.test(pkg.main)) {
    r.cmd = ['node', pkg.main];
    d.start = r.cmd.join(' ');
    d.reasons.push('Start aus main');
  } else {
    r.problems.push('Kein Startbefehl: scripts.start oder main fehlt');
  }
  const web = NODE_WEB_DEPS.some((x) => x in deps);
  const bot = NODE_BOT_DEPS.some((x) => x in deps);
  d.worker = bot && !web;
  if (d.worker) d.reasons.push('Bot-Bibliothek ohne Web-Framework: Hintergrunddienst');
  d.containerPort = d.worker ? null : DEFAULT_PORTS.node;
  if (!d.worker) d.reasons.push(`Port ${DEFAULT_PORTS.node} (Umgebungsvariable PORT ist gesetzt)`);
  return r;
}

function pythonFramework(texts: string): PythonFramework {
  if (/\bfastapi\b/i.test(texts)) return 'fastapi';
  if (/\bflask\b/i.test(texts)) return 'flask';
  if (/\b(discord\.py|py-cord|nextcord|import discord|from discord)\b/i.test(texts))
    return 'discord';
  return 'none';
}

function detectPython(data: ProjectInspectData): Recipe {
  const r = base('python');
  const d = r.detection;
  const port = DEFAULT_PORTS.python;
  if (data.files['requirements.txt'] !== undefined) {
    d.reasons.push('requirements.txt gefunden');
    r.install = ['pip', 'install', '--no-cache-dir', '-r', 'requirements.txt'];
  } else if (data.files['pyproject.toml'] !== undefined) {
    d.reasons.push('pyproject.toml gefunden');
    r.install = ['pip', 'install', '--no-cache-dir', '.'];
  } else {
    r.problems.push('requirements.txt bzw. pyproject.toml ist nicht lesbar');
  }
  const entry = (['main.py', 'app.py', 'bot.py'] as const).find((f) => data.files[f] !== undefined);
  const texts = [
    data.files['requirements.txt'] ?? '',
    data.files['pyproject.toml'] ?? '',
    entry ? (data.files[entry] ?? '') : '',
  ].join('\n');
  const fw = pythonFramework(texts);
  d.framework = fw;

  const procfile = data.files.Procfile;
  if (procfile !== undefined) {
    const lines = procfile.split(/\r?\n/);
    const web = lines.find((l) => /^web:/.test(l));
    const worker = lines.find((l) => /^worker:/.test(l));
    const line = web ?? worker;
    if (line) {
      const tokens = safeTokens(line.slice(line.indexOf(':') + 1), port);
      if (tokens) {
        r.cmd = tokens;
        d.worker = web === undefined;
        d.start = tokens.join(' ');
        d.reasons.push(`Start aus Procfile (${web ? 'web' : 'worker'})`);
      } else {
        d.warnings.push(
          'Procfile-Befehl enthält Zeichen außerhalb von A–Z, 0–9 und ._:=/@%+,- und wird ignoriert',
        );
      }
    }
  }
  if (r.cmd === null) {
    if (!entry) {
      r.problems.push('Kein Startpunkt: Procfile, main.py, app.py oder bot.py fehlt');
    } else {
      const module = entry.replace(/\.py$/, '');
      if (!MODULE_RE.test(module)) r.problems.push('Ungültiger Modulname');
      const source = data.files[entry] ?? '';
      const appVar = /^([A-Za-z_][A-Za-z0-9_]{0,40})\s*=\s*FastAPI\(/m.exec(source)?.[1] ?? 'app';
      switch (fw) {
        case 'fastapi':
          r.cmd = [
            'python',
            '-m',
            'uvicorn',
            `${module}:${appVar}`,
            '--host',
            '0.0.0.0',
            '--port',
            String(port),
          ];
          d.reasons.push(`FastAPI erkannt (${entry})`);
          if (!/\buvicorn\b/i.test(texts)) d.warnings.push('uvicorn fehlt in den Abhängigkeiten');
          break;
        case 'flask':
          r.cmd = [
            'python',
            '-m',
            'flask',
            '--app',
            module,
            'run',
            '--host',
            '0.0.0.0',
            '--port',
            String(port),
          ];
          d.reasons.push(`Flask erkannt (${entry})`);
          break;
        case 'discord':
          r.cmd = ['python', entry];
          d.worker = true;
          d.reasons.push(`Discord-Bot erkannt (${entry}): Hintergrunddienst`);
          break;
        case 'none':
          r.cmd = ['python', entry];
          d.worker = true;
          d.reasons.push(`${entry} ohne Web-Framework: Hintergrunddienst`);
          break;
      }
      if (r.cmd) d.start = r.cmd.join(' ');
    }
  }
  d.containerPort = d.worker ? null : port;
  return r;
}

function detectStatic(data: ProjectInspectData): Recipe | null {
  const dir: Recipe['staticDir'] = has(data, 'index.html')
    ? '.'
    : data.sub.public.includes('index.html')
      ? 'public'
      : data.sub.dist.includes('index.html')
        ? 'dist'
        : null;
  if (dir === null) return null;
  const r = base('static');
  r.staticDir = dir;
  r.detection.containerPort = DEFAULT_PORTS.static;
  r.detection.start = 'Webserver (Caddy)';
  r.detection.reasons.push(`index.html in ${dir === '.' ? 'der Wurzel' : `${dir}/`}`);
  return r;
}

/** Applies the rules to the files project.inspect read. */
export function detectProject(data: ProjectInspectData): Recipe {
  const composeFile = COMPOSE_FILES.find((f) => has(data, f)) ?? null;
  if (composeFile) {
    const r = base('compose');
    r.composeFile = composeFile;
    r.detection.reasons.push(`${composeFile} gefunden (M21-Prüfung)`);
    r.detection.containerPort = null;
    if (data.files[composeFile] === undefined)
      r.problems.push(`${composeFile} ist zu groß oder nicht lesbar`);
    const text = data.files[composeFile] ?? '';
    const published = /\$\{PORT\}:(\d{1,5})/.exec(text);
    const port = published ? Number(published[1]) : null;
    if (port === null || port < 1 || port > 65535) {
      r.detection.worker = true;
      r.detection.reasons.push('kein ${BIND}:${PORT}:<Port> in der Compose-Datei: ohne Domain');
    } else {
      r.detection.containerPort = port;
      r.detection.reasons.push(`Port ${port} als \${BIND}:\${PORT}:${port} veröffentlicht`);
    }
    return r;
  }
  if (has(data, 'Dockerfile')) {
    const r = base('dockerfile');
    r.detection.reasons.push('Dockerfile gefunden: wird so gebaut');
    const text = data.files.Dockerfile ?? '';
    const expose = /^\s*EXPOSE\s+(\d{1,5})/im.exec(text);
    const port = expose ? Number(expose[1]) : null;
    if (port !== null && port >= 1 && port <= 65535) {
      r.detection.containerPort = port;
      r.detection.reasons.push(`Port ${port} aus EXPOSE`);
    } else {
      r.detection.containerPort = DEFAULT_PORTS.dockerfile;
      r.detection.warnings.push(
        `Kein EXPOSE im Dockerfile, Port ${DEFAULT_PORTS.dockerfile} angenommen`,
      );
    }
    return r;
  }
  if (data.entries.some((e) => e.name === 'Dockerfile' && e.type === 'link')) {
    const r = base('dockerfile');
    r.problems.push('Dockerfile ist ein symbolischer Link');
    return r;
  }
  if (has(data, 'package.json')) {
    if (data.files['package.json'] === undefined) {
      const r = base('node');
      r.problems.push('package.json ist zu groß');
      return r;
    }
    return detectNode(data);
  }
  if (has(data, 'requirements.txt') || has(data, 'pyproject.toml')) return detectPython(data);
  const s = detectStatic(data);
  if (s) return s;
  const r = base('static');
  r.problems.push(
    'Keine Projektart erkannt (compose.yml, Dockerfile, package.json, requirements.txt oder index.html fehlt)',
  );
  return r;
}

/**
 * Recipe for the kind the admin confirmed (may differ from the detected one).
 * Problems explain why that kind cannot be built from this commit.
 */
export function recipeForKind(kind: ProjectKind, data: ProjectInspectData): Recipe {
  const detected = detectProject(data);
  if (detected.detection.kind === kind) return detected;
  switch (kind) {
    case 'compose':
    case 'dockerfile': {
      const r = base(kind);
      r.problems.push(
        kind === 'compose' ? 'Keine Compose-Datei im Repo' : 'Kein Dockerfile im Repo',
      );
      return r;
    }
    case 'node': {
      if (data.files['package.json'] === undefined) {
        const r = base('node');
        r.problems.push('Keine lesbare package.json im Repo');
        return r;
      }
      const r = detectNode(data);
      if (r.detection.kind !== 'node') {
        const n = base('node');
        n.problems.push('Kein Startbefehl: scripts.start oder main fehlt');
        return n;
      }
      return r;
    }
    case 'python': {
      if (has(data, 'requirements.txt') || has(data, 'pyproject.toml')) return detectPython(data);
      const r = base('python');
      r.problems.push('requirements.txt bzw. pyproject.toml fehlt');
      return r;
    }
    case 'static': {
      const s = detectStatic(data);
      if (s) return s;
      if (data.files['package.json'] !== undefined) {
        const r = detectNode(data);
        if (r.detection.kind === 'static') return r;
      }
      const r = base('static');
      r.problems.push('Keine index.html und kein Build-Skript');
      return r;
    }
  }
}
