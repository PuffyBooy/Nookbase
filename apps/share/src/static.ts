import fs from 'node:fs';
import path from 'node:path';

/** Fixed MIME allowlist. Anything else in the UI build is not served. */
export const MIME: Readonly<Record<string, string>> = {
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
};

const ASSET_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const MAX_FILE = 5 * 1024 * 1024;
const MAX_TOTAL = 50 * 1024 * 1024;

/**
 * Reads a regular file without following a symlink: opened with O_NOFOLLOW, checked with
 * fstat on that same handle (no second lookup by path), bounded in size.
 */
function readRegular(file: string, max: number): Buffer | null {
  let fd: number;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  } catch {
    return null;
  }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size > max) return null;
    return fs.readFileSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

export interface StaticFile {
  body: Buffer;
  type: string;
}

export interface UiFiles {
  index: Buffer | null;
  /** M39 Teil 2: the guest door page (door.html), null when the build has none. */
  door: Buffer | null;
  /** M40: the guest upload page (upload.html). */
  upload?: Buffer | null;
  assets: ReadonlyMap<string, StaticFile>;
}

/**
 * Loads the mini UI once at start-up into memory. Requests are answered by an exact
 * lookup in this map, so no request path ever reaches the filesystem (no traversal).
 * Only regular files directly in `<uiDir>/assets` (no symlinks, no subfolders) with an
 * allowlisted extension are loaded.
 */
export function loadUi(uiDir: string, warn: (msg: string) => void = () => {}): UiFiles {
  let index: Buffer | null = null;
  let door: Buffer | null = null;
  const assets = new Map<string, StaticFile>();
  let root: string;
  try {
    root = fs.realpathSync(uiDir);
  } catch {
    warn('UI-Ordner nicht gefunden');
    return { index, door, assets };
  }
  index = readRegular(path.join(root, 'index.html'), MAX_FILE);
  if (!index) warn('index.html fehlt im UI-Ordner');
  door = readRegular(path.join(root, 'door.html'), MAX_FILE);
  // Optional: without it /s/u/<token> answers 503.
  const upload = readRegular(path.join(root, 'upload.html'), MAX_FILE);

  const assetsDir = path.join(root, 'assets');
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(assetsDir, { withFileTypes: true });
  } catch {
    return { index, door, upload, assets };
  }
  let total = 0;
  for (const e of entries) {
    if (!e.isFile() || !ASSET_NAME.test(e.name) || e.name.includes('..')) continue;
    const type = MIME[path.extname(e.name).toLowerCase()];
    if (!type) continue;
    const body = readRegular(path.join(assetsDir, e.name), MAX_FILE);
    if (!body || total + body.length > MAX_TOTAL) continue;
    total += body.length;
    assets.set(e.name, { body, type });
  }
  return { index, door, upload, assets };
}
