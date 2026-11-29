import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import https from 'node:https';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  integrationCertProbeSchema,
  integrationSettingsSchema,
  type IntegrationCertProbe,
} from '@hz/shared';
import { auditLog } from '../src/db/schema.js';
import { IntegrationError, IntegrationHttp } from '../src/integrations/http.js';
import { SENTINEL, withIntegrations, type IntegrationSetup } from './integrations-helpers.js';

/**
 * Trust on first use for self-signed certificates (FRITZ!Box, Proxmox): the
 * probe reads the certificate without sending anything, the pin replaces the
 * host name check but never the chain check, a changed certificate fails.
 */

let hasOpenssl = true;
try {
  execFileSync('openssl', ['version'], { stdio: 'ignore' });
} catch {
  hasOpenssl = false;
}

interface Cert {
  key: string;
  cert: string;
  fingerprint: string;
}

/** Self-signed like a FRITZ!Box: names fritz.box, no CA flag, reached by IP. */
function makeCert(cn = 'fritz.box'): Cert {
  const dir = mkdtempSync(join(tmpdir(), 'hz-pin-'));
  execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'ec',
      '-pkeyopt',
      'ec_paramgen_curve:prime256v1',
      '-nodes',
      '-keyout',
      join(dir, 'k.pem'),
      '-out',
      join(dir, 'c.pem'),
      '-days',
      '3',
      '-subj',
      `/CN=${cn}`,
      '-addext',
      `subjectAltName=DNS:${cn}`,
      '-addext',
      'basicConstraints=critical,CA:FALSE',
    ],
    { stdio: 'ignore' },
  );
  const fp = execFileSync('openssl', [
    'x509',
    '-in',
    join(dir, 'c.pem'),
    '-noout',
    '-fingerprint',
    '-sha256',
  ])
    .toString()
    .trim()
    .replace(/^.*=/, '');
  return {
    key: readFileSync(join(dir, 'k.pem'), 'utf8'),
    cert: readFileSync(join(dir, 'c.pem'), 'utf8'),
    fingerprint: fp,
  };
}

/** Like Proxmox: a leaf signed by the node's own CA, which the server does not send. */
function makeCaSigned(cn = 'pve.lan'): Cert {
  const dir = mkdtempSync(join(tmpdir(), 'hz-pin-ca-'));
  const o = (args: string[]) => execFileSync('openssl', args, { stdio: 'ignore' });
  const f = (n: string) => join(dir, n);
  o([
    'req',
    '-x509',
    '-newkey',
    'ec',
    '-pkeyopt',
    'ec_paramgen_curve:prime256v1',
    '-nodes',
    '-keyout',
    f('ca.key'),
    '-out',
    f('ca.pem'),
    '-days',
    '3',
    '-subj',
    '/CN=PVE Cluster CA',
  ]);
  o([
    'req',
    '-newkey',
    'ec',
    '-pkeyopt',
    'ec_paramgen_curve:prime256v1',
    '-nodes',
    '-keyout',
    f('k.pem'),
    '-out',
    f('c.csr'),
    '-subj',
    `/CN=${cn}`,
  ]);
  writeFileSync(f('ext'), `subjectAltName=DNS:${cn}\nbasicConstraints=critical,CA:FALSE\n`);
  o([
    'x509',
    '-req',
    '-in',
    f('c.csr'),
    '-CA',
    f('ca.pem'),
    '-CAkey',
    f('ca.key'),
    '-CAcreateserial',
    '-out',
    f('c.pem'),
    '-days',
    '3',
    '-extfile',
    f('ext'),
  ]);
  const fp = execFileSync('openssl', [
    'x509',
    '-in',
    f('c.pem'),
    '-noout',
    '-fingerprint',
    '-sha256',
  ])
    .toString()
    .trim()
    .replace(/^.*=/, '');
  return {
    key: readFileSync(f('k.pem'), 'utf8'),
    cert: readFileSync(f('c.pem'), 'utf8'),
    fingerprint: fp,
  };
}

const servers: https.Server[] = [];
let s: IntegrationSetup | undefined;
afterEach(async () => {
  await s?.t.app.close();
  s = undefined;
  for (const srv of servers.splice(0)) {
    srv.closeAllConnections();
    await new Promise<void>((r) => srv.close(() => r()));
  }
});

interface Box {
  base: string;
  requests: { url: string; auth: string | undefined }[];
  /** Swap the certificate (box was reset or someone sits in between). */
  setCert: (c: Cert) => void;
}

async function startBox(c: Cert): Promise<Box> {
  const requests: Box['requests'] = [];
  const server = https.createServer({ key: c.key, cert: c.cert }, (q, r) => {
    requests.push({ url: q.url ?? '', auth: q.headers.authorization });
    r.statusCode = 500;
    r.end('no');
  });
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return {
    base: `https://127.0.0.1:${(server.address() as AddressInfo).port}`,
    requests,
    setCert: (n) => server.setSecureContext({ key: n.key, cert: n.cert }),
  };
}

async function failure(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (err) {
    if (err instanceof IntegrationError) return err.text;
    throw err;
  }
  throw new Error('expected a failure');
}

describe.skipIf(!hasOpenssl)('certificate pin (http client)', () => {
  it('probe reads the certificate and sends nothing', async () => {
    const c = makeCert();
    const box = await startBox(c);
    const r = await new IntegrationHttp().probeCertificate(box.base);
    expect(r.fingerprint).toBe(c.fingerprint);
    expect(r.subject).toBe('fritz.box');
    expect(r.altNames).toEqual(['fritz.box']);
    expect(r.selfSigned).toBe(true);
    expect(r.trusted).toBe(false);
    expect(r.chainPem).toContain('-----BEGIN CERTIFICATE-----');
    // No HTTP request reached the server, so no credential could.
    expect(box.requests).toEqual([]);
  });

  it('probe refuses http and link-local targets', async () => {
    const http = new IntegrationHttp();
    expect(await failure(http.probeCertificate('http://127.0.0.1:1'))).toBe('Unerwartete Antwort');
    expect(await failure(http.probeCertificate('https://169.254.169.254'))).toBe(
      'Nicht erreichbar',
    );
  });

  it('pin replaces the host name check, a wrong pin or new certificate fails', async () => {
    const c = makeCert();
    const box = await startBox(c);
    const http = new IntegrationHttp();
    // The CA alone does not help: the box is reached by IP, the cert names fritz.box.
    expect(await failure(http.request({ base: box.base, path: '/', ca: c.cert }))).toBe(
      'TLS-Fehler (Zertifikat prüfen)',
    );
    const ok = await http.request({ base: box.base, path: '/', ca: c.cert, pin: c.fingerprint });
    expect(ok.status).toBe(500);
    const wrongPin = c.fingerprint.replace(/^../, c.fingerprint.startsWith('00') ? '11' : '00');
    expect(
      await failure(http.request({ base: box.base, path: '/', ca: c.cert, pin: wrongPin })),
    ).toBe('Zertifikat hat sich geändert, bitte neu bestätigen');
    // A different self-signed cert with the same name: the chain check fails first.
    box.setCert(makeCert());
    expect(
      await failure(http.request({ base: box.base, path: '/', ca: c.cert, pin: c.fingerprint })),
    ).toBe('TLS-Fehler (Zertifikat prüfen)');
    // Only the one pinned request reached the box.
    expect(box.requests).toHaveLength(1);
  });

  it('a leaf signed by an unsent CA (Proxmox) can be pinned', async () => {
    const c = makeCaSigned();
    const box = await startBox(c);
    const http = new IntegrationHttp();
    const r = await http.probeCertificate(box.base);
    expect(r).toMatchObject({ fingerprint: c.fingerprint, selfSigned: false, trusted: false });
    // Without the pin the stored leaf is no trust anchor.
    expect(await failure(http.request({ base: box.base, path: '/', ca: r.chainPem }))).toBe(
      'TLS-Fehler (Zertifikat prüfen)',
    );
    const ok = await http.request({
      base: box.base,
      path: '/',
      ca: r.chainPem,
      pin: r.fingerprint,
    });
    expect(ok.status).toBe(500);
    // Another leaf from another CA with the same name still fails.
    box.setCert(makeCaSigned());
    expect(
      await failure(
        http.request({ base: box.base, path: '/', ca: r.chainPem, pin: r.fingerprint }),
      ),
    ).toBe('TLS-Fehler (Zertifikat prüfen)');
  });

  it('a pin without CA does nothing (normal verification stays)', async () => {
    const c = makeCert();
    const box = await startBox(c);
    expect(
      await failure(
        new IntegrationHttp().request({ base: box.base, path: '/', pin: c.fingerprint }),
      ),
    ).toBe('TLS-Fehler (Zertifikat prüfen)');
  });
});

describe.skipIf(!hasOpenssl)('certificate pin (routes)', () => {
  async function setup(): Promise<{ c: Cert; box: Box }> {
    const c = makeCert();
    const box = await startBox(c);
    s = await withIntegrations();
    const res = await s.configure('fritzbox', { url: box.base, username: 'hz', secret: SENTINEL });
    expect(res.statusCode).toBe(200);
    return { c, box };
  }

  const probe = async (body?: unknown): Promise<IntegrationCertProbe> => {
    if (!s) throw new Error('no setup');
    const res = await s.req('POST', '/api/fritzbox/cert/probe', body ?? {});
    expect(res.statusCode, res.body).toBe(200);
    return integrationCertProbeSchema.parse(res.json());
  };

  it('probe, trust with step-up, settings show the pin, requests then pass TLS', async () => {
    const { c, box } = await setup();
    if (!s) throw new Error('no setup');
    const before = integrationSettingsSchema.parse(
      (await s.req('GET', '/api/fritzbox/settings')).json(),
    );
    expect(before.error).toBe('TLS-Fehler (Zertifikat prüfen)');
    // Failed TLS: the secret never left the core.
    expect(box.requests).toEqual([]);

    const p = await probe();
    expect(p).toMatchObject({ fingerprint: c.fingerprint, selfSigned: true, pinned: false });

    s.expireStepUp();
    const noStep = await s.req('POST', '/api/fritzbox/cert/trust', { fingerprint: p.fingerprint });
    expect(noStep.statusCode).toBe(403);
    expect(noStep.json()).toEqual({ ok: false, error: 'step_up_required' });

    await s.stepUp();
    const trusted = await s.req('POST', '/api/fritzbox/cert/trust', { fingerprint: p.fingerprint });
    expect(trusted.statusCode, trusted.body).toBe(200);
    const st = integrationSettingsSchema.parse(trusted.json());
    expect(st).toMatchObject({ caSet: true, certPin: c.fingerprint });
    // The refresh after pinning got through TLS (the fake answers 500).
    expect(st.error).not.toBe('TLS-Fehler (Zertifikat prüfen)');
    expect(box.requests.length).toBeGreaterThan(0);
    expect((await probe()).pinned).toBe(true);

    const audit = s.t.db.db.select().from(auditLog).all();
    const row = audit.find((a) => a.action === 'fritzbox.cert_pinned');
    expect(row).toBeDefined();
    expect(JSON.stringify(audit)).not.toContain(SENTINEL);
    expect(JSON.stringify(audit)).not.toContain('BEGIN CERTIFICATE');
  });

  it('trust refuses a fingerprint that is not what the server presents now', async () => {
    const { box } = await setup();
    if (!s) throw new Error('no setup');
    const seen = await probe();
    box.setCert(makeCert());
    await s.stepUp();
    const res = await s.req('POST', '/api/fritzbox/cert/trust', { fingerprint: seen.fingerprint });
    expect(res.statusCode).toBe(409);
    const st = integrationSettingsSchema.parse(
      (await s.req('GET', '/api/fritzbox/settings')).json(),
    );
    expect(st).toMatchObject({ caSet: false, certPin: null });
  });

  it('malformed fingerprints are refused', async () => {
    await setup();
    if (!s) throw new Error('no setup');
    await s.stepUp();
    for (const fingerprint of ['abc', 'ab:cd', `${'AA:'.repeat(31)}A`, `${'aa:'.repeat(31)}aa`]) {
      const res = await s.req('POST', '/api/fritzbox/cert/trust', { fingerprint });
      expect(res.statusCode, fingerprint).toBe(400);
    }
  });

  it('a pasted CA or a new origin drops the pin; a changed certificate is reported', async () => {
    const { box } = await setup();
    if (!s) throw new Error('no setup');
    const p = await probe();
    await s.stepUp();
    expect(
      (await s.req('POST', '/api/fritzbox/cert/trust', { fingerprint: p.fingerprint })).statusCode,
    ).toBe(200);

    // Certificate swapped behind the pin: fixed text, nothing sent.
    const sent = box.requests.length;
    box.setCert(makeCert());
    const tested = integrationSettingsSchema.parse(
      (await s.req('POST', '/api/fritzbox/test')).json(),
    );
    expect(tested.error).toBe('TLS-Fehler (Zertifikat prüfen)');
    expect(box.requests.length).toBe(sent);

    const other = makeCert('other.lan');
    const withCa = await s.configure('fritzbox', { caCert: other.cert });
    expect(integrationSettingsSchema.parse(withCa.json())).toMatchObject({
      caSet: true,
      certPin: null,
    });

    const p2 = await probe();
    expect(
      (await s.req('POST', '/api/fritzbox/cert/trust', { fingerprint: p2.fingerprint })).statusCode,
    ).toBe(200);
    const moved = await s.configure('fritzbox', {
      url: 'https://127.0.0.2:1',
      secret: SENTINEL,
    });
    expect(integrationSettingsSchema.parse(moved.json())).toMatchObject({
      certPin: null,
      caSet: false,
    });
  });

  it('probe only takes the stored https URL', async () => {
    s = await withIntegrations();
    const none = await s.req('POST', '/api/fritzbox/cert/probe', {});
    expect(none.statusCode).toBe(400);
    // A session cannot point the probe at an arbitrary host.
    const given = await s.req('POST', '/api/fritzbox/cert/probe', { url: 'https://example.org' });
    expect(given.statusCode).toBe(400);
    // Port 1 on loopback refuses at once (the save runs one fetch).
    await s.configure('fritzbox', { url: 'http://127.0.0.1:1', secret: SENTINEL });
    const plain = await s.req('POST', '/api/fritzbox/cert/probe', {});
    expect(plain.statusCode).toBe(400);
  });

  it('probe and trust are behind the module gate', async () => {
    s = await withIntegrations({ modules: { fritzbox: false } });
    expect((await s.req('POST', '/api/fritzbox/cert/probe', {})).statusCode).toBe(404);
    expect(
      (await s.req('POST', '/api/fritzbox/cert/trust', { fingerprint: `${'AB:'.repeat(31)}AB` }))
        .statusCode,
    ).toBe(404);
  });
});
