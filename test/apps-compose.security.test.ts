import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * deploy/apps/docker-compose.yml (CasaOS, Unraid, Portainer ...): the core must stay
 * reachable only through `tailscale serve` (docs/NETWORK.md). Text checks, so a later
 * edit that adds a published port, Funnel or a wildcard bind fails here.
 */
const FILE = resolve(import.meta.dirname, '../deploy/apps/docker-compose.yml');
const compose = readFileSync(FILE, 'utf8');
const code = compose
  .split('\n')
  .filter((l) => !l.trimStart().startsWith('#'))
  .join('\n');

function service(name: string): string {
  const m = new RegExp(`\\n  ${name}:\\n([\\s\\S]*?)(?=\\n  [a-z][\\w-]*:\\n|\\n[a-z])`).exec(code);
  if (!m?.[1]) throw new Error(`service ${name} missing`);
  return m[1];
}

describe('deploy/apps/docker-compose.yml', () => {
  it('publishes no port and never uses the host network', () => {
    expect(code).not.toMatch(/^\s*ports:/m);
    expect(code).not.toMatch(/^\s*expose:/m);
    expect(code).not.toContain('network_mode: host');
    expect(code).not.toContain('0.0.0.0');
  });

  it('runs the core inside the tailscale node, bound to loopback', () => {
    const core = service('core');
    expect(core).toContain('network_mode: service:tailscale');
    expect(core).toContain('HZ_HOST: 127.0.0.1');
    expect(core).toContain('read_only: true');
    expect(core).toMatch(/cap_drop:\n\s+- ALL/);
    expect(core).toContain('no-new-privileges:true');
    // No Docker socket for the core: containers are managed by agents.
    expect(core).not.toContain('docker.sock');
  });

  it('shares the core with tailscale serve only, never Funnel', () => {
    expect(code).not.toMatch(/funnel/i);
    expect(code).toContain('"Proxy": "http://127.0.0.1:8080"');
    expect(code).toContain('"HTTPS": true');
    const ts = service('tailscale');
    expect(ts).toContain('TS_SERVE_CONFIG: /config/serve.json');
    // Protected from UI actions by the agent (apps/agent/src/actions/protected.ts).
    expect(ts).toContain('hz.role: core-net');
    expect(ts).toMatch(/cap_drop:\n\s+- ALL/);
    expect(ts).not.toContain('privileged');
    expect(ts).not.toMatch(/SYS_ADMIN|SYS_MODULE/);
  });

  it('keeps every secret out of the file', () => {
    expect(code).toContain('HZ_SECRET_KEY: ${HZ_SECRET_KEY:?');
    expect(code).toContain('TS_AUTHKEY: ${TS_AUTHKEY:-}');
    expect(code).not.toMatch(/tskey-/);
  });
});
