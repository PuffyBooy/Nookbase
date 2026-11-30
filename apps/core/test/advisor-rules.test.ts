import { describe, expect, it } from 'vitest';
import { parseSuggestionAction } from '@hz/shared';
import {
  ADVISOR_RULES,
  linearTrend,
  proposedCpus,
  runRules,
  usesLatestTag,
  type AdvisorContainer,
  type AdvisorInput,
  type AdvisorServer,
  type AdvisorRule,
} from '../src/advisor/rules.js';

const NOW = Date.UTC(2026, 10, 29, 12, 0, 0);
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

function container(over: Partial<AdvisorContainer> = {}): AdvisorContainer {
  return {
    id: 'cont-aaaaaaaa',
    name: 'webapp',
    image: 'ghcr.io/me/webapp:1.2.3',
    state: 'running',
    health: 'healthy',
    cpuLimit: 2,
    protected: false,
    gameId: null,
    ports: [],
    ...over,
  };
}

function server(over: Partial<AdvisorServer> = {}): AdvisorServer {
  return {
    id: 'srv-aaaaaaaa',
    name: 'heimserver',
    online: true,
    cpuCores: 4,
    ramPct: 40,
    ramHours: [],
    swapHours: [],
    diskHours: [],
    updates: { total: 0, security: 0 },
    rebootRequired: false,
    fail2banBanned: 0,
    listeningPorts: [],
    containers: [],
    ...over,
  };
}

function input(over: Partial<AdvisorInput> = {}): AdvisorInput {
  return { now: NOW, servers: [server()], games: [], vulns: null, ...over };
}

const rule = (id: string): AdvisorRule => {
  const r = ADVISOR_RULES.find((x) => x.id === id);
  if (!r) throw new Error(`no rule ${id}`);
  return r;
};

describe('stage-1 rules', () => {
  it('a healthy server gives no suggestion at all', () => {
    expect(runRules(input({ servers: [server({ containers: [container()] })] }))).toEqual([]);
  });

  it('server.ram-high: only with enough hours and a mean above 85 %', () => {
    const r = rule('server.ram-high');
    expect(r.evaluate(input({ servers: [server({ ramHours: Array(23).fill(95) })] }))).toEqual([]);
    expect(r.evaluate(input({ servers: [server({ ramHours: Array(48).fill(80) })] }))).toEqual([]);
    const [f] = r.evaluate(input({ servers: [server({ ramHours: Array(48).fill(91) })] }));
    expect(f).toMatchObject({ severity: 'warn', area: 'server', action: null });
    expect(f?.title).toBe('RAM auf heimserver dauerhaft über 85 %');
    expect(f?.why).toContain('91 %');
  });

  it('server.disk-full-soon: trend to 100 % within 14 days proposes cleanup', () => {
    const r = rule('server.disk-full-soon');
    // +1 percentage point per day, now at 90 %: full in about 10 days.
    const hours = Array.from({ length: 7 * 24 }, (_, i) => {
      const ts = NOW - (7 * 24 - i) * HOUR;
      return { ts, pct: 90 - (NOW - ts) / DAY };
    });
    const [f] = r.evaluate(input({ servers: [server({ diskHours: hours })] }));
    expect(f?.severity).toBe('warn');
    expect(f?.title).toMatch(/in ca\. 1\d Tagen voll/);
    expect(parseSuggestionAction(f?.action)).not.toBeNull();
    expect(f?.action?.type).toBe('cleanup.run');
    // Flat usage: nothing.
    const flat = hours.map((h) => ({ ...h, pct: 70 }));
    expect(r.evaluate(input({ servers: [server({ diskHours: flat })] }))).toEqual([]);
  });

  it('server.swap: info when swap stays above 10 %', () => {
    const r = rule('server.swap');
    expect(r.evaluate(input({ servers: [server({ swapHours: Array(12).fill(4) })] }))).toEqual([]);
    expect(
      r.evaluate(input({ servers: [server({ swapHours: Array(12).fill(30) })] }))[0],
    ).toMatchObject({
      severity: 'info',
    });
  });

  it('server.imbalance: full server next to an idle one', () => {
    const r = rule('server.imbalance');
    const full = server({ ramHours: Array(48).fill(92) });
    const idle = server({ id: 'srv-bbbbbbbb', name: 'raspi', ramHours: Array(48).fill(12) });
    const [f] = r.evaluate(input({ servers: [full, idle] }));
    expect(f?.title).toBe('heimserver ist voll, raspi fast leer');
    expect(r.evaluate(input({ servers: [full] }))).toEqual([]);
  });

  it('docker.no-limit: running plain containers with a known missing limit only', () => {
    const r = rule('docker.no-limit');
    const s = server({
      containers: [
        container({ id: 'c1-aaaaaaaa', cpuLimit: null }),
        container({ id: 'c2-aaaaaaaa', cpuLimit: undefined }), // older agent: unknown
        container({ id: 'c3-aaaaaaaa', cpuLimit: null, protected: true }),
        container({ id: 'c4-aaaaaaaa', cpuLimit: null, gameId: 'game-xxxxxxxx' }),
        container({ id: 'c5-aaaaaaaa', cpuLimit: null, state: 'exited' }),
      ],
    });
    const out = r.evaluate(input({ servers: [s] }));
    expect(out.map((f) => f.key)).toEqual(['c1-aaaaaaaa']);
    expect(out[0]?.action).toEqual({
      type: 'container.setCpuLimit',
      params: { containerId: 'c1-aaaaaaaa', cpus: 2 },
    });
    expect(proposedCpus(null)).toBe(1);
    expect(proposedCpus(1)).toBe(0.5);
    expect(proposedCpus(64)).toBe(8);
  });

  it('docker.latest: no tag or :latest, digests are pinned', () => {
    expect(usesLatestTag('nginx')).toBe(true);
    expect(usesLatestTag('nginx:latest')).toBe(true);
    expect(usesLatestTag('registry.local:5000/app')).toBe(true);
    expect(usesLatestTag('registry.local:5000/app:1.0')).toBe(false);
    expect(usesLatestTag('nginx@sha256:abc')).toBe(false);
    const r = rule('docker.latest');
    const out = r.evaluate(
      input({ servers: [server({ containers: [container({ image: 'app:latest' })] })] }),
    );
    expect(out[0]?.title).toBe('webapp auf heimserver nutzt :latest');
  });

  it('docker.no-healthcheck: running containers without health status', () => {
    const r = rule('docker.no-healthcheck');
    const out = r.evaluate(
      input({ servers: [server({ containers: [container({ health: 'none' })] })] }),
    );
    expect(out).toHaveLength(1);
    expect(out[0]?.severity).toBe('info');
  });

  it('security.port-public: 0.0.0.0 and unbound ports, never game containers', () => {
    const r = rule('security.port-public');
    const s = server({
      containers: [
        container({
          id: 'c1-aaaaaaaa',
          ports: [
            { privatePort: 3000, publicPort: 3000, ip: '0.0.0.0', proto: 'tcp' },
            { privatePort: 3000, publicPort: 3000, ip: '::', proto: 'tcp' },
          ],
        }),
        container({
          id: 'c2-aaaaaaaa',
          ports: [{ privatePort: 80, publicPort: 8080, ip: '100.64.0.5', proto: 'tcp' }],
        }),
        container({
          id: 'c3-aaaaaaaa',
          gameId: 'g-aaaaaaaa',
          ports: [{ privatePort: 25565, publicPort: 25565, ip: '0.0.0.0', proto: 'tcp' }],
        }),
      ],
    });
    const out = r.evaluate(input({ servers: [s] }));
    expect(out.map((f) => f.key)).toEqual(['c1-aaaaaaaa']);
    expect(out[0]?.title).toBe('Port 3000/tcp von webapp auf allen Adressen offen');
    expect(out[0]?.severity).toBe('warn');
  });

  it('security.vulns-critical: crit with an image update', () => {
    const r = rule('security.vulns-critical');
    const s = server({ containers: [container()] });
    const vulns = [
      { serverId: s.id, serverName: s.name, containerName: 'webapp', critical: 2, high: 5 },
      { serverId: s.id, serverName: s.name, containerName: 'other', critical: 0, high: 3 },
    ];
    const out = r.evaluate(input({ servers: [s], vulns }));
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ severity: 'crit', action: { type: 'container.update' } });
    expect(r.evaluate(input({ servers: [s], vulns: null }))).toEqual([]);
  });

  it('security.updates-pending: needs 14 days (minAgeMs) and offers update.applyNow', () => {
    const r = rule('security.updates-pending');
    const out = r.evaluate(input({ servers: [server({ updates: { total: 3, security: 1 } })] }));
    expect(out[0]).toMatchObject({
      severity: 'warn',
      minAgeMs: 14 * DAY,
      action: { type: 'update.applyNow' },
    });
  });

  it('security.reboot-required: offers server.reboot', () => {
    const r = rule('security.reboot-required');
    const out = r.evaluate(input({ servers: [server({ rebootRequired: true })] }));
    expect(out[0]?.action).toEqual({ type: 'server.reboot', params: { serverId: 'srv-aaaaaaaa' } });
  });

  it('security.fail2ban-missing: SSH on all addresses without fail2ban', () => {
    const r = rule('security.fail2ban-missing');
    const ssh = [{ proto: 'tcp' as const, address: '0.0.0.0', port: 22 }];
    expect(
      r.evaluate(input({ servers: [server({ fail2banBanned: null, listeningPorts: ssh })] })),
    ).toHaveLength(1);
    expect(
      r.evaluate(input({ servers: [server({ fail2banBanned: 0, listeningPorts: ssh })] })),
    ).toEqual([]);
    const local = [{ proto: 'tcp' as const, address: '100.64.0.5', port: 22 }];
    expect(
      r.evaluate(input({ servers: [server({ fail2banBanned: null, listeningPorts: local })] })),
    ).toEqual([]);
  });

  it('game.no-backup: played lately and no backup within 7 days', () => {
    const r = rule('game.no-backup');
    const g = {
      id: 'game-aaaaaaaa',
      name: 'minecraft',
      serverId: 'srv-aaaaaaaa',
      serverName: 'heimserver',
      lastBackupAt: null,
      playedHours14d: 12,
    };
    expect(r.evaluate(input({ games: [g] }))[0]).toMatchObject({
      severity: 'warn',
      action: { type: 'game.backup', params: { gameId: 'game-aaaaaaaa' } },
    });
    expect(r.evaluate(input({ games: [{ ...g, lastBackupAt: NOW - DAY }] }))).toEqual([]);
    expect(r.evaluate(input({ games: [{ ...g, playedHours14d: 0 }] }))).toEqual([]);
  });

  it('every action a rule makes is in SUGGESTION_ACTIONS with valid params', () => {
    const s = server({
      rebootRequired: true,
      updates: { total: 2, security: 0 },
      containers: [container({ cpuLimit: null })],
    });
    for (const f of runRules(input({ servers: [s] }))) {
      if (f.action) expect(parseSuggestionAction(f.action), f.ruleId).not.toBeNull();
    }
  });

  it('one failing rule does not stop the others; duplicates are merged', () => {
    const boom: AdvisorRule = {
      id: 'boom',
      evaluate: () => {
        throw new Error('x');
      },
    };
    const twice: AdvisorRule = {
      id: 'twice',
      evaluate: (i) => [
        ...rule('security.reboot-required').evaluate(i),
        ...rule('security.reboot-required').evaluate(i),
      ],
    };
    const errors: string[] = [];
    const out = runRules(
      input({ servers: [server({ rebootRequired: true })] }),
      [boom, twice],
      (id) => errors.push(id),
    );
    expect(errors).toEqual(['boom']);
    expect(out).toHaveLength(1);
  });

  it('linearTrend fits a line', () => {
    const t = linearTrend([
      { ts: 0, pct: 10 },
      { ts: 10, pct: 20 },
    ]);
    expect(t?.slope).toBeCloseTo(1);
    expect(linearTrend([{ ts: 0, pct: 1 }])).toBeNull();
  });
});
