import {
  androidPackageSchema,
  doorAndroidButtonSchema,
  type DoorAndroid,
  type DoorAndroidInput,
  type DoorAndroidStatus,
} from '@hz/shared';
import type { FastifyBaseLogger } from 'fastify';
import { readZip, ZipError, type ZipArchive } from '../games/zip.js';
import { HttpError } from '../http/errors.js';
import { adbClient, AdbError, type AdbClient, type AdbTarget } from './adb.js';

/*
 * The intercom app in a virtual Android (api/door.ts "virtual Android"). Every command
 * string is built here from fixed text and checked numbers or package names; the only
 * free text (the login form) is printable ASCII in single quotes. Button labels from
 * the settings are only compared with the UI dump, never sent to the device.
 */

const UI_FILE = '/data/local/tmp/nb-ui.xml';
const APK_FILE = '/data/local/tmp/nb-door.apk';
/** XAPK / APKS bundle: at most this many APKs and OBB files. */
export const XAPK_MAX_APKS = 20;
export const XAPK_MAX_OBBS = 5;
const XAPK_LIMITS = {
  maxBytes: 200 * 1024 * 1024,
  maxEntries: 500,
  maxUncompressed: 400 * 1024 * 1024,
  maxRatio: 100,
};
const splitFile = (i: number): string => `/data/local/tmp/nb-split-${i}.apk`;
const APK_NAME = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,99}\.apk$/;
const OBB_PATH =
  /^Android\/obb\/([A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z][A-Za-z0-9_]*)+)\/([A-Za-z0-9_][A-Za-z0-9_.-]{0,99}\.obb)$/;

export interface Bundle {
  /** Base first, then splits. */
  apks: { name: string; data: Buffer }[];
  obbs: { path: string; data: Buffer }[];
}

/**
 * An upload is a plain APK (AndroidManifest.xml at the top) or an XAPK/APKS bundle:
 * top-level `*.apk` files are installed together, `Android/obb/<package>/*.obb` go to
 * shared storage, everything else (manifest.json, icon) is ignored. Unsafe archives
 * (zip slip, symlinks, bombs, ZIP64) are refused by readZip.
 */
export function readBundle(buf: Buffer): Bundle {
  let zip: ZipArchive;
  try {
    zip = readZip(buf, XAPK_LIMITS);
  } catch (err) {
    const msg = err instanceof ZipError ? err.message : 'Archiv nicht lesbar';
    throw new HttpError(
      400,
      'invalid_input',
      undefined,
      `Keine gültige APK/XAPK: ${msg}`.slice(0, 200),
    );
  }
  if (zip.has('AndroidManifest.xml')) return { apks: [{ name: 'base.apk', data: buf }], obbs: [] };
  const files = zip.entries.filter((e) => !e.dir);
  const apkNames = files.map((e) => e.name).filter((n) => APK_NAME.test(n));
  const obbNames = files.map((e) => e.name).filter((n) => OBB_PATH.test(n));
  if (apkNames.length === 0) {
    throw new HttpError(400, 'invalid_input', undefined, 'Keine APK im Archiv');
  }
  if (apkNames.length > XAPK_MAX_APKS || obbNames.length > XAPK_MAX_OBBS) {
    throw new HttpError(400, 'invalid_input', undefined, 'Zu viele Dateien im Archiv');
  }
  // The base APK first (pm takes the first path as base when names say nothing).
  apkNames.sort(
    (a, b) => Number(b === 'base.apk') - Number(a === 'base.apk') || a.localeCompare(b),
  );
  const apks = apkNames.map((name) => {
    const data = zip.read(name, XAPK_LIMITS.maxUncompressed);
    if (data.length < 4 || data.readUInt32LE(0) !== 0x04034b50) {
      throw new HttpError(400, 'invalid_input', undefined, 'Datei im Archiv ist keine APK');
    }
    return { name, data };
  });
  const obbs = obbNames.map((name) => {
    const m = OBB_PATH.exec(name);
    return {
      path: `/sdcard/Android/obb/${m?.[1] ?? ''}/${m?.[2] ?? ''}`,
      data: zip.read(name, XAPK_LIMITS.maxUncompressed),
    };
  });
  return { apks, obbs };
}

const KEYCODES = { back: 4, home: 3, enter: 66, delete: 67, recents: 187 } as const;
const KEY_WAKEUP = 224;
/** Time for the app to come up after a start, and between two buttons. */
export const ANDROID_LAUNCH_WAIT_MS = 3_000;
export const ANDROID_STEP_WAIT_MS = 1_500;
/** An open gives up after this long (it may wait behind a screenshot or a poll). */
export const ANDROID_PRESS_DEADLINE_MS = 45_000;

function num(n: number): string {
  if (!Number.isInteger(n) || n < 0 || n > 9_999) throw new Error('bad coordinate');
  return String(n);
}

function pkg(p: string): string {
  return androidPackageSchema.parse(p);
}

/** `input text` argument: printable ASCII, single quoted, spaces as %s. */
export function quoteText(text: string): string {
  if (!/^[\x20-\x7e]{1,200}$/.test(text)) throw new Error('bad text');
  return `'${text.replace(/ /g, '%s').replace(/'/g, `'\\''`)}'`;
}

/** The only commands the core sends to the virtual Android. */
export const ANDROID_COMMANDS = {
  screencap: () => 'screencap -p',
  tap: (x: number, y: number) => `input tap ${num(x)} ${num(y)}`,
  swipe: (x1: number, y1: number, x2: number, y2: number) =>
    `input swipe ${num(x1)} ${num(y1)} ${num(x2)} ${num(y2)} 300`,
  /** A slow drag for "slide to open" controls. */
  slide: (x1: number, y1: number, x2: number, y2: number) =>
    `input swipe ${num(x1)} ${num(y1)} ${num(x2)} ${num(y2)} 800`,
  key: (code: number) => `input keyevent ${num(code)}`,
  text: (text: string) => `input text ${quoteText(text)}`,
  uiDump: () => `uiautomator dump ${UI_FILE} >/dev/null 2>&1; cat ${UI_FILE}; rm -f ${UI_FILE}`,
  launch: (p: string) => `monkey -p ${pkg(p)} -c android.intent.category.LAUNCHER 1`,
  installed: (p: string) => `pm path ${pkg(p)}`,
  packages: () => 'pm list packages -3',
  install: () => `pm install -r -g ${APK_FILE}; rm -f ${APK_FILE}`,
  /** Base APK plus splits of an XAPK/APKS bundle, pushed as nb-split-<i>.apk. */
  installSplits: (n: number) => {
    if (!Number.isInteger(n) || n < 1 || n > XAPK_MAX_APKS) throw new Error('bad split count');
    const files = Array.from({ length: n }, (_, i) => splitFile(i)).join(' ');
    return `pm install -r -g ${files}; rm -f ${files}`;
  },
  notifications: () => 'dumpsys notification --noredact',
} as const;

// ---- parsing -----------------------------------------------------------------------------

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export function pngSize(png: Buffer): { width: number; height: number } | null {
  if (png.length < 24 || !png.subarray(0, 8).equals(PNG_MAGIC)) return null;
  const width = png.readUInt32BE(16);
  const height = png.readUInt32BE(20);
  if (width < 1 || height < 1 || width > 10_000 || height > 10_000) return null;
  return { width, height };
}

export interface UiNode {
  text: string;
  desc: string;
  id: string;
  enabled: boolean;
  bounds: { l: number; t: number; r: number; b: number };
}

function unescapeXml(s: string): string {
  return s.replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (_m, e: string) => {
    if (e === 'amp') return '&';
    if (e === 'lt') return '<';
    if (e === 'gt') return '>';
    if (e === 'quot') return '"';
    if (e === 'apos') return "'";
    const code = e.startsWith('#x') ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
    return code > 0 && code < 0x110000 ? String.fromCodePoint(code) : '';
  });
}

/** Nodes of a `uiautomator dump` (only what the core needs). */
export function parseUiDump(xml: string): UiNode[] {
  const nodes: UiNode[] = [];
  for (const m of xml.matchAll(/<node\b([^>]*)>/g)) {
    const attrs = new Map<string, string>();
    for (const a of (m[1] ?? '').matchAll(/([\w-]+)="([^"]*)"/g)) {
      attrs.set(a[1] ?? '', unescapeXml(a[2] ?? ''));
    }
    const b = /^\[(\d+),(\d+)\]\[(\d+),(\d+)\]$/.exec(attrs.get('bounds') ?? '');
    if (!b) continue;
    const [l, t, r, bt] = [b[1], b[2], b[3], b[4]].map((x) => Number(x));
    if (![l, t, r, bt].every((x) => x !== undefined && x >= 0 && x <= 9_999)) continue;
    nodes.push({
      text: attrs.get('text') ?? '',
      desc: attrs.get('content-desc') ?? '',
      id: attrs.get('resource-id') ?? '',
      enabled: attrs.get('enabled') !== 'false',
      bounds: { l: l ?? 0, t: t ?? 0, r: r ?? 0, b: bt ?? 0 },
    });
  }
  return nodes;
}

const norm = (s: string): string => s.trim().toLowerCase();

/** The node for a button label: resource id (full or after `:id/`), description or text. */
export function findButton(nodes: UiNode[], label: string): UiNode | null {
  const want = norm(label);
  const hit = (n: UiNode): boolean =>
    n.id === label ||
    (n.id.includes(':id/') && n.id.slice(n.id.indexOf(':id/') + 4) === label) ||
    (n.desc !== '' && norm(n.desc) === want) ||
    (n.text !== '' && norm(n.text) === want);
  const found = nodes.filter((n) => hit(n) && n.bounds.r > n.bounds.l && n.bounds.b > n.bounds.t);
  return found.find((n) => n.enabled) ?? found[0] ?? null;
}

export type SlideDir = 'right' | 'left' | 'up' | 'down';

/**
 * A step of the open sequence: a tap on a button, or `slide:<label>` (also
 * `slide-left:`, `slide-up:`, `slide-down:`) for a "slide to open" control.
 */
export function parseStep(step: string): { label: string; slide: SlideDir | null } {
  const m = /^slide(?:-(left|right|up|down))?:(.+)$/.exec(step);
  if (!m?.[2]) return { label: step, slide: null };
  return { label: m[2].trim(), slide: (m[1] as SlideDir | undefined) ?? 'right' };
}

/**
 * Start and end of a slide over a found element. A long element is the track (the knob
 * sits at its start, the drag ends at its other end); a small one is the knob itself (the
 * drag goes to the screen edge).
 */
export function slidePath(
  n: UiNode,
  dir: SlideDir,
  screen: { w: number; h: number },
): { x1: number; y1: number; x2: number; y2: number } {
  const { l, t, r, b } = n.bounds;
  const w = r - l;
  const h = b - t;
  const cx = Math.floor((l + r) / 2);
  const cy = Math.floor((t + b) / 2);
  const clamp = (v: number, max: number): number => Math.max(0, Math.min(max - 1, Math.floor(v)));
  if (dir === 'right' || dir === 'left') {
    const track = w > 2 * h;
    const half = h / 2;
    const start = track ? (dir === 'right' ? l + half : r - half) : cx;
    const end = dir === 'right' ? (track ? r - half : screen.w - half) : track ? l + half : half;
    return { x1: clamp(start, screen.w), y1: cy, x2: clamp(end, screen.w), y2: cy };
  }
  const track = h > 2 * w;
  const half = w / 2;
  const start = track ? (dir === 'down' ? t + half : b - half) : cy;
  const end = dir === 'down' ? (track ? b - half : screen.h - half) : track ? t + half : half;
  return { x1: cx, y1: clamp(start, screen.h), x2: cx, y2: clamp(end, screen.h) };
}

export function center(n: UiNode): { x: number; y: number } {
  return {
    x: Math.floor((n.bounds.l + n.bounds.r) / 2),
    y: Math.floor((n.bounds.t + n.bounds.b) / 2),
  };
}

/** The label of the smallest element at a point that has an id, a description or a text. */
export function labelAt(nodes: UiNode[], x: number, y: number): string | null {
  const inside = nodes
    .filter((n) => x >= n.bounds.l && x < n.bounds.r && y >= n.bounds.t && y < n.bounds.b)
    .sort(
      (a, b) =>
        (a.bounds.r - a.bounds.l) * (a.bounds.b - a.bounds.t) -
        (b.bounds.r - b.bounds.l) * (b.bounds.b - b.bounds.t),
    );
  for (const n of inside) {
    for (const v of [n.id, n.desc, n.text]) {
      const p = doorAndroidButtonSchema.safeParse(v);
      if (p.success) return p.data;
    }
  }
  return null;
}

/**
 * Identities of the active notifications of one package (`key@update time`). Only the
 * current list counts, not the archive of old ones.
 */
export function notificationIds(dump: string, appPackage: string): Set<string> {
  const end = dump.search(
    /\n\s*(?:Snoozed notifications|mArchive|Archive \(|Notification Archive)/,
  );
  const active = end >= 0 ? dump.slice(0, end) : dump;
  const ids = new Set<string>();
  for (const block of active.split('NotificationRecord(').slice(1)) {
    const p = /\bpkg=(\S+)/.exec(block)?.[1];
    if (p !== appPackage) continue;
    const key = /\bkey=([^\s:)]+)/.exec(block)?.[1] ?? '';
    const time = /\b(?:mUpdateTimeMs|postTime|mCreationTimeMs)=(\d+)/.exec(block)?.[1] ?? '';
    if (key !== '') ids.add(`${key}@${time}`);
  }
  return ids;
}

export function packageList(out: string): Set<string> {
  const set = new Set<string>();
  for (const line of out.split('\n')) {
    const m = /^package:(\S+)$/.exec(line.trim());
    if (m?.[1] && androidPackageSchema.safeParse(m[1]).success) set.add(m[1]);
  }
  return set;
}

// ---- service -----------------------------------------------------------------------------

const ADB_TEXT: Record<AdbError['kind'], string> = {
  connect: 'Android nicht erreichbar (ADB)',
  auth: 'Android verlangt eine ADB-Freigabe (ro.adb.secure=0 nötig)',
  timeout: 'Android antwortet nicht (Zeitüberschreitung)',
  protocol: 'Android hat die Verbindung abgebrochen',
  refused: 'Android hat den Befehl abgelehnt',
  too_big: 'Antwort von Android zu groß',
};

function androidError(err: unknown): HttpError {
  if (err instanceof HttpError) return err;
  const text = err instanceof AdbError ? ADB_TEXT[err.kind] : 'Android-Befehl fehlgeschlagen';
  return new HttpError(502, 'android_error', undefined, text);
}

export interface DoorAndroidDeps {
  log: FastifyBaseLogger;
  settings: () => DoorAndroid | null;
  /** Tests: a different client or no waiting. */
  client?: (target: AdbTarget) => AdbClient;
  sleep?: (ms: number) => Promise<void>;
}

const realSleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export class DoorAndroidService {
  private chain: Promise<unknown> = Promise.resolve();
  /** An APK install is running: an open fails fast instead of waiting minutes. */
  private installing = false;
  private seen: Set<string> | null = null;
  private seenFor = '';

  constructor(private readonly deps: DoorAndroidDeps) {}

  private config(): DoorAndroid {
    const s = this.deps.settings();
    if (s === null) {
      throw new HttpError(409, 'conflict', undefined, 'Kein virtuelles Android eingestellt');
    }
    return s;
  }

  /** One ADB job at a time (a tap must not land in the middle of an open). */
  private run<T>(fn: (adb: AdbClient, s: DoorAndroid) => Promise<T>): Promise<T> {
    const s = this.config();
    const adb = (this.deps.client ?? adbClient)({ host: s.host, port: s.port });
    const job = this.chain.then(
      () => fn(adb, s),
      () => fn(adb, s),
    );
    this.chain = job.catch(() => undefined);
    return job.catch((err: unknown) => {
      if (err instanceof AdbError) throw err;
      throw androidError(err);
    });
  }

  /** Waiting between steps (tests replace it). */
  wait: (ms: number) => Promise<void> = realSleep;

  private sleep(ms: number): Promise<void> {
    return (this.deps.sleep ?? this.wait)(ms);
  }

  async status(): Promise<DoorAndroidStatus> {
    const s = this.deps.settings();
    if (s === null)
      return { configured: false, connected: false, appInstalled: false, error: null };
    try {
      const out = await this.run((adb) =>
        adb.exec(ANDROID_COMMANDS.installed(s.appPackage), { timeoutMs: 5_000 }),
      );
      return {
        configured: true,
        connected: true,
        appInstalled: out.toString('utf8').includes('package:'),
        error: null,
      };
    } catch (err) {
      return {
        configured: true,
        connected: false,
        appInstalled: false,
        error: err instanceof AdbError ? err.kind : 'other',
      };
    }
  }

  /** Reachable and the app installed (door state, no error). */
  async available(): Promise<boolean> {
    const st = await this.status();
    return st.connected && st.appInstalled;
  }

  screen(): Promise<{ png: Buffer; width: number; height: number }> {
    return this.run(async (adb) => {
      const png = await adb.exec(ANDROID_COMMANDS.screencap(), {
        maxBytes: 8 * 1024 * 1024,
        timeoutMs: 10_000,
      });
      const size = pngSize(png);
      if (!size) throw new HttpError(502, 'android_error', undefined, 'Kein Bildschirmbild');
      return { png, ...size };
    });
  }

  input(i: DoorAndroidInput): Promise<void> {
    const cmd =
      i.kind === 'tap'
        ? ANDROID_COMMANDS.tap(i.x, i.y)
        : i.kind === 'swipe'
          ? ANDROID_COMMANDS.swipe(i.x1, i.y1, i.x2, i.y2)
          : i.kind === 'key'
            ? ANDROID_COMMANDS.key(KEYCODES[i.key])
            : ANDROID_COMMANDS.text(i.text);
    return this.run(async (adb) => {
      await adb.exec(cmd, { timeoutMs: 10_000 });
    });
  }

  /** Starts the app; refuses when Android has no such app (wrong package in the settings). */
  launch(): Promise<void> {
    return this.run(async (adb, s) => {
      const out = (
        await adb.exec(ANDROID_COMMANDS.launch(s.appPackage), { timeoutMs: 10_000 })
      ).toString('utf8');
      if (/No activities found|monkey aborted/i.test(out)) {
        throw new HttpError(
          502,
          'android_error',
          undefined,
          'App nicht gefunden: App-Paket in den Einstellungen prüfen',
        );
      }
    });
  }

  /** Apps the admin installed (third-party packages). */
  userPackages(): Promise<string[]> {
    return this.run(async (adb) => [
      ...packageList(
        (await adb.exec(ANDROID_COMMANDS.packages(), { timeoutMs: 10_000 })).toString('utf8'),
      ),
    ]);
  }

  /** The configured app package is installed. */
  installed(): Promise<boolean> {
    return this.run(async (adb, s) =>
      (await adb.exec(ANDROID_COMMANDS.installed(s.appPackage), { timeoutMs: 5_000 }))
        .toString('utf8')
        .includes('package:'),
    );
  }

  private async dump(adb: AdbClient): Promise<UiNode[]> {
    const xml = await adb.exec(ANDROID_COMMANDS.uiDump(), {
      maxBytes: 4 * 1024 * 1024,
      timeoutMs: 15_000,
    });
    return parseUiDump(xml.toString('utf8'));
  }

  /** The first button is on the current screen (nothing is tapped). */
  check(): Promise<boolean> {
    return this.run(
      async (adb, s) =>
        findButton(await this.dump(adb), parseStep(s.buttons[0] ?? '').label) !== null,
    );
  }

  pick(x: number, y: number): Promise<string | null> {
    return this.run(async (adb) => labelAt(await this.dump(adb), x, y));
  }

  /** Taps the buttons in order. Starts the app once if the first is not on screen. */
  async press(): Promise<void> {
    if (this.installing) {
      throw new HttpError(409, 'conflict', undefined, 'Die App wird gerade installiert');
    }
    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<never>((_r, reject) => {
      timer = setTimeout(
        () => reject(new HttpError(502, 'android_error', undefined, 'Android antwortet nicht')),
        ANDROID_PRESS_DEADLINE_MS,
      );
    });
    try {
      await Promise.race([this.pressSteps(), deadline]);
    } catch (err) {
      throw androidError(err);
    } finally {
      clearTimeout(timer);
    }
  }

  private pressSteps(): Promise<void> {
    return this.run(async (adb, s) => {
      await adb.exec(ANDROID_COMMANDS.key(KEY_WAKEUP), { timeoutMs: 5_000 });
      for (const [i, step] of s.buttons.entries()) {
        if (i > 0) await this.sleep(ANDROID_STEP_WAIT_MS);
        const { label, slide } = parseStep(step);
        let nodes = await this.dump(adb);
        let node = findButton(nodes, label);
        if (node === null && i === 0) {
          await adb.exec(ANDROID_COMMANDS.launch(s.appPackage), { timeoutMs: 10_000 });
          await this.sleep(ANDROID_LAUNCH_WAIT_MS);
          nodes = await this.dump(adb);
          node = findButton(nodes, label);
        }
        if (node === null) {
          throw new HttpError(
            502,
            'android_error',
            undefined,
            `Knopf ${i + 1} in der App nicht gefunden`,
          );
        }
        if (slide !== null) {
          // Screen size: the biggest node of the dump (the root window).
          const w = Math.max(...nodes.map((n) => n.bounds.r));
          const h = Math.max(...nodes.map((n) => n.bounds.b));
          const p = slidePath(node, slide, { w, h });
          await adb.exec(ANDROID_COMMANDS.slide(p.x1, p.y1, p.x2, p.y2), { timeoutMs: 8_000 });
        } else {
          const c = center(node);
          await adb.exec(ANDROID_COMMANDS.tap(c.x, c.y), { timeoutMs: 5_000 });
        }
      }
    });
  }

  /** Installs an uploaded APK or XAPK/APKS bundle; returns the new package (null for an update). */
  async install(apk: Buffer): Promise<string | null> {
    if (apk.length < 4 || apk.readUInt32LE(0) !== 0x04034b50) {
      throw new HttpError(400, 'invalid_input', undefined, 'Keine APK-Datei');
    }
    const bundle = readBundle(apk);
    if (this.installing) {
      throw new HttpError(409, 'conflict', undefined, 'Die App wird gerade installiert');
    }
    this.installing = true;
    try {
      return await this.installNow(bundle);
    } finally {
      this.installing = false;
    }
  }

  private installNow(bundle: Bundle): Promise<string | null> {
    return this.run(async (adb) => {
      const before = packageList(
        (await adb.exec(ANDROID_COMMANDS.packages(), { timeoutMs: 10_000 })).toString('utf8'),
      );
      let cmd: string;
      const [single] = bundle.apks;
      if (bundle.apks.length === 1 && single) {
        await adb.push(APK_FILE, single.data, { timeoutMs: 300_000 });
        cmd = ANDROID_COMMANDS.install();
      } else {
        for (const [i, a] of bundle.apks.entries()) {
          await adb.push(splitFile(i), a.data, { timeoutMs: 300_000 });
        }
        cmd = ANDROID_COMMANDS.installSplits(bundle.apks.length);
      }
      for (const o of bundle.obbs) await adb.push(o.path, o.data, { timeoutMs: 300_000 });
      const out = (await adb.exec(cmd, { timeoutMs: 180_000 })).toString('utf8');
      if (!/\bSuccess\b/.test(out)) {
        this.deps.log.info('android apk install refused');
        throw new HttpError(502, 'android_error', undefined, 'Android hat die APK abgelehnt');
      }
      const after = packageList(
        (await adb.exec(ANDROID_COMMANDS.packages(), { timeoutMs: 10_000 })).toString('utf8'),
      );
      return [...after].find((p) => !before.has(p)) ?? null;
    });
  }

  /** Forget the notification state (settings changed, module switched). */
  reset(): void {
    this.seen = null;
  }

  /**
   * Reads the notification list. True when a notification of the app appeared since the
   * last poll (the first poll only remembers what is there).
   */
  async pollRing(): Promise<boolean> {
    const s = this.deps.settings();
    if (s === null || !s.ringNotifications) {
      this.seen = null;
      return false;
    }
    let ids: Set<string>;
    try {
      const out = await this.run((adb) =>
        adb.exec(ANDROID_COMMANDS.notifications(), { maxBytes: 4 * 1024 * 1024, timeoutMs: 8_000 }),
      );
      ids = notificationIds(out.toString('utf8'), s.appPackage);
    } catch {
      return false;
    }
    const scope = `${s.host}:${s.port}/${s.appPackage}`;
    const prev = this.seen;
    const fresh = prev !== null && this.seenFor === scope && [...ids].some((id) => !prev.has(id));
    this.seen = ids;
    this.seenFor = scope;
    return fresh;
  }
}
