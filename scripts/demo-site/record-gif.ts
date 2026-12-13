import { execFileSync } from 'node:child_process';
import { mkdirSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { extname, join, normalize, relative, sep } from 'node:path';
import { chromium, type Page } from '@playwright/test';

/**
 * Records the short tour GIF at the top of the README from the static live demo
 * (docs/DEMO.md), so the GIF shows exactly what the demo shows: sample data only.
 * Needs ffmpeg.
 *
 *   pnpm exec tsx scripts/demo-site/record-gif.ts <site-dir> [out.gif]
 *
 * <site-dir> is the folder that holds the demo build under /Nookbase/ (as on GitHub Pages).
 */

const SITE = process.argv[2] ?? 'test-results/demo-site';
const OUT = process.argv[3] ?? 'docs/screenshots/demo/nookbase-tour.gif';
const BASE = '/Nookbase';
const PORT = 8178;
const VIDEO_DIR = 'test-results/demo-video';
const TYPES: Record<string, string> = {
  '.html': 'text/html',
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.woff2': 'font/woff2',
};

/** Every file under `dir`, as absolute paths. */
function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    return statSync(p).isDirectory() ? walk(p) : [p];
  });
}

/**
 * Static files like GitHub Pages: index.html for folders, 404.html for the SPA routes.
 * Only files listed up front are served; the request path is a map key, never a file path.
 */
function serve(root: string): Server {
  const files = new Map<string, Buffer>();
  for (const file of walk(root)) {
    const url = '/' + relative(root, file).split(sep).join('/');
    const data = readFileSync(file);
    files.set(url, data);
    if (url.endsWith('/index.html')) files.set(url.slice(0, -'index.html'.length), data);
  }
  const notFound = files.get(`${BASE}/404.html`) ?? Buffer.from('not found');
  return createServer((req, res) => {
    const path = (req.url ?? '/').split('?')[0] ?? '/';
    const data = files.get(path) ?? files.get(`${path}/`);
    if (!data) {
      res.writeHead(404, { 'Content-Type': 'text/html' });
      res.end(notFound);
      return;
    }
    const type = data === files.get(`${path}/`) ? '.html' : extname(path);
    res.writeHead(200, { 'Content-Type': TYPES[type] ?? 'text/html' });
    res.end(data);
  }).listen(PORT, '127.0.0.1');
}

/** Clicks the sidebar entry for `href` (the rail's links keep the paths without base). */
async function nav(page: Page, href: string, pause = 2600): Promise<void> {
  await page.locator(`nav[aria-label="Main navigation"] a[href="${href}"]`).click();
  await page.waitForTimeout(pause);
}

async function main(): Promise<void> {
  const root = normalize(join(process.cwd(), SITE));
  const server = serve(root);
  rmSync(VIDEO_DIR, { recursive: true, force: true });
  const browser = await chromium.launch();
  try {
    const size = { width: 1280, height: 800 };
    const context = await browser.newContext({
      viewport: size,
      colorScheme: 'dark',
      recordVideo: { dir: VIDEO_DIR, size },
    });
    const page = await context.newPage();
    const videoStart = Date.now();
    await page.goto(`http://127.0.0.1:${PORT}${BASE}/`);
    await page.getByRole('navigation', { name: 'Main navigation' }).waitFor();
    // The demo note is for visitors of the demo; the GIF has its own caption.
    await page.evaluate("document.querySelector('.hz-demo-banner')?.remove()");
    const start = Date.now();
    await page.waitForTimeout(3200);
    await nav(page, '/servers');
    await page.getByText('heimserver', { exact: true }).last().click();
    await page.waitForTimeout(3200);
    await nav(page, '/containers');
    await nav(page, '/games');
    await nav(page, '/apps');
    await page.mouse.wheel(0, 500);
    await page.waitForTimeout(2000);
    await nav(page, '/map');
    await nav(page, '/rack');
    await nav(page, '/', 1500);
    const video = page.video();
    await context.close();
    const webm = await video?.path();
    if (!webm) throw new Error('no video recorded');

    // Skip the first frames (blank page while loading), then a two-pass palette GIF.
    const skip = (start - videoStart) / 1000;
    mkdirSync(join(OUT, '..'), { recursive: true });
    const filters = 'fps=8,scale=960:-1:flags=lanczos';
    execFileSync('ffmpeg', [
      '-y',
      '-v',
      'error',
      '-ss',
      skip.toFixed(2),
      '-i',
      webm,
      '-vf',
      `${filters},split[a][b];[a]palettegen=max_colors=128:stats_mode=diff[p];[b][p]paletteuse=dither=bayer:bayer_scale=5:diff_mode=rectangle`,
      '-loop',
      '0',
      OUT,
    ]);
    console.warn(`tour gif: ${OUT} (${(statSync(OUT).size / 1e6).toFixed(1)} MB)`);
  } finally {
    await browser.close();
    server.close();
  }
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
