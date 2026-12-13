import { execFileSync } from 'node:child_process';
import { copyFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';

/**
 * Static build of the live demo for GitHub Pages (docs/DEMO.md): the web app with
 * VITE_HZ_STATIC_DEMO=1 under /Nookbase/, the recorded demo data next to it and a 404.html
 * that loads the app for every route.
 *
 *   pnpm exec tsx scripts/demo-site/build-site.ts <demo-snapshot.json> <out-dir>
 */

const SNAPSHOT = resolve(process.argv[2] ?? 'test-results/demo-snapshot.json');
const OUT = resolve(process.argv[3] ?? '_site');
const BASE = process.env.HZ_DEMO_BASE ?? '/Nookbase/';

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    return statSync(p).isDirectory() ? walk(p) : [p];
  });
}

rmSync(OUT, { recursive: true, force: true });
execFileSync('pnpm', ['--filter', '@hz/web', 'exec', 'vite', 'build', '--outDir', OUT], {
  stdio: 'inherit',
  env: { ...process.env, VITE_HZ_STATIC_DEMO: '1', HZ_DEMO_BASE: BASE },
});
// Pages compresses by itself; the .gz/.br copies are for the core only.
for (const f of walk(OUT)) if (/\.(gz|br)$/.test(f)) rmSync(f);
copyFileSync(SNAPSHOT, join(OUT, 'demo-snapshot.json'));
copyFileSync(join(OUT, 'index.html'), join(OUT, '404.html'));
console.warn(`demo site: ${OUT} (base ${BASE})`);
