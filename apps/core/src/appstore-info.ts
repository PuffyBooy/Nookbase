// Info page for the app-store templates (Unraid, CasaOS, Umbrel; docs/APP-STORES.md).
// Those systems want an "Open" button that points at a LAN port. Nookbase itself is
// never on the LAN: the core binds 127.0.0.1 inside the Tailscale sidecar and is only
// reachable through `tailscale serve` (docs/NETWORK.md). This tiny server runs in its
// own container from the same image, serves one static page that says where Nookbase
// is, and nothing else: no data, no API, no proxy to the core.
// Start: node dist/appstore-info.js
import { createServer, type Server } from 'node:http';
import { pathToFileURL } from 'node:url';
import { PRODUCT_NAME } from '@hz/shared';

const HOSTNAME_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

export interface InfoPageOptions {
  /** Tailscale machine name of the sidecar (TS_HOSTNAME), e.g. nookbase. */
  hostname: string;
}

/** Machine name from the environment, or the default when it is missing or invalid. */
export function infoHostname(raw: string | undefined): string {
  const v = (raw ?? '').trim().toLowerCase();
  return HOSTNAME_RE.test(v) ? v : 'nookbase';
}

export function renderInfoPage({ hostname }: InfoPageOptions): string {
  // hostname passed HOSTNAME_RE, PRODUCT_NAME is a constant: nothing here needs escaping.
  const url = `https://${hostname}.&lt;your-tailnet&gt;.ts.net`;
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${PRODUCT_NAME}</title>
<style>
  :root { color-scheme: dark light; }
  body { margin: 0; font: 16px/1.5 system-ui, sans-serif; background: #111214; color: #e8e6e1; }
  main { max-width: 40rem; margin: 4rem auto; padding: 0 1.5rem; }
  h1 { font-size: 1.6rem; margin: 0 0 1rem; }
  h2 { font-size: 1.1rem; margin: 2rem 0 0.5rem; }
  code { font: 0.95em ui-monospace, monospace; background: #1c1d20; padding: 0.1rem 0.35rem; border-radius: 4px; }
  a { color: #f2a93b; }
  ol { padding-left: 1.25rem; }
  .muted { color: #a5a29b; }
  @media (prefers-color-scheme: light) {
    body { background: #f6f5f2; color: #1b1c1f; }
    code { background: #e8e6e1; }
    a { color: #9a5b00; }
    .muted { color: #5c5a55; }
  }
</style>
</head>
<body>
<main>
<h1>${PRODUCT_NAME} runs in your tailnet</h1>
<p>${PRODUCT_NAME} is never reachable on your local network or the internet. Open it from any device that is signed in to the same Tailscale account:</p>
<p><code>${url}</code></p>
<ol>
  <li>The exact address is listed as machine <code>${hostname}</code> in the <a href="https://login.tailscale.com/admin/machines" rel="noreferrer">Tailscale admin console</a>.</li>
  <li>MagicDNS and HTTPS certificates must be on (<a href="https://login.tailscale.com/admin/dns" rel="noreferrer">DNS settings</a>).</li>
  <li>The first visit may take a few seconds while Tailscale gets the certificate.</li>
</ol>
<h2 lang="de">Deutsch</h2>
<p lang="de">${PRODUCT_NAME} ist nur in deinem Tailnet erreichbar, nie im Heimnetz oder im Internet. Öffne <code>${url}</code> auf einem Gerät mit Tailscale. Die genaue Adresse steht beim Gerät <code>${hostname}</code> in der Tailscale-Konsole.</p>
<p class="muted">This page is static and shows no data.</p>
</main>
</body>
</html>
`;
}

export function createInfoServer(opts: InfoPageOptions): Server {
  const page = renderInfoPage(opts);
  return createServer((req, res) => {
    const headers = {
      'content-security-policy':
        "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'",
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
      'cache-control': 'no-store',
    };
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { ...headers, allow: 'GET, HEAD', 'content-type': 'text/plain' });
      res.end('Method Not Allowed\n');
      return;
    }
    if (req.url === '/healthz') {
      res.writeHead(200, { ...headers, 'content-type': 'text/plain' });
      res.end(req.method === 'HEAD' ? undefined : 'ok\n');
      return;
    }
    res.writeHead(200, { ...headers, 'content-type': 'text/html; charset=utf-8' });
    res.end(req.method === 'HEAD' ? undefined : page);
  });
}

function main(): void {
  const port = Number(process.env.HZ_INFO_PORT ?? '8080');
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    process.stderr.write('HZ_INFO_PORT: 1-65535\n');
    process.exit(1);
  }
  const server = createInfoServer({ hostname: infoHostname(process.env.HZ_TS_HOSTNAME) });
  // Own container without access to the core: listening on all interfaces only
  // exposes the static page above.
  server.listen(port, '0.0.0.0');
  const stop = (): void => {
    server.close(() => process.exit(0));
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
