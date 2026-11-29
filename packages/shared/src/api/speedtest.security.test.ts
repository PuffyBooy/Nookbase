import { describe, expect, it } from 'vitest';
import { SPEEDTEST_MAX_BYTES, SPEEDTEST_MAX_SECONDS } from '../agent-automation.js';
import {
  defaultSpeedtestSettings,
  effectiveSpeedtestEngine,
  ooklaInstallRequestSchema,
  speedtestQuerySchema,
  speedtestResponseSchema,
  speedtestResultSchema,
  speedtestSettingsRequestSchema,
  speedtestSettingsSchema,
  SPEEDTEST_INTERVALS,
} from './speedtest.js';

describe('speedtest schema: settings', () => {
  it('defaults are valid and within the agent caps', () => {
    const s = speedtestSettingsSchema.parse(defaultSpeedtestSettings);
    expect(s.maxMb * 1024 * 1024).toBeLessThanOrEqual(SPEEDTEST_MAX_BYTES);
    expect(s.maxSeconds).toBeLessThanOrEqual(SPEEDTEST_MAX_SECONDS);
  });

  it('only the fixed intervals', () => {
    for (const h of SPEEDTEST_INTERVALS) {
      expect(speedtestSettingsRequestSchema.safeParse({ intervalHours: h }).success).toBe(true);
    }
    for (const h of [0, 5, 48, 1.5, '6']) {
      expect(
        speedtestSettingsRequestSchema.safeParse({ intervalHours: h }).success,
        String(h),
      ).toBe(false);
    }
  });

  it.each([
    { maxMb: 9 },
    { maxMb: SPEEDTEST_MAX_BYTES / (1024 * 1024) + 1 },
    { maxMb: 10.5 },
    { maxSeconds: 2 },
    { maxSeconds: SPEEDTEST_MAX_SECONDS + 1 },
    { minDownMbps: 0 },
    { minDownMbps: -5 },
    { minUpMbps: 100_001 },
    { minUpMbps: Number.POSITIVE_INFINITY },
    { serverId: '../x' },
    { url: 'https://example.org' },
    { host: 'speed.example.org' },
    {},
  ])('rejects %o', (v) => {
    expect(speedtestSettingsRequestSchema.safeParse(v).success).toBe(false);
  });

  it('accepts null thresholds and a null server', () => {
    expect(
      speedtestSettingsRequestSchema.safeParse({
        serverId: null,
        minDownMbps: null,
        minUpMbps: null,
      }).success,
    ).toBe(true);
  });
});

describe('speedtest schema: query and responses', () => {
  it('days is 7, 30 or 90 (default 7)', () => {
    expect(speedtestQuerySchema.parse({})).toEqual({ days: 7 });
    expect(speedtestQuerySchema.parse({ days: '30' })).toEqual({ days: 30 });
    for (const d of ['8', '0', '-7', '7.5', 'abc', '365']) {
      expect(speedtestQuerySchema.safeParse({ days: d }).success, d).toBe(false);
    }
    expect(speedtestQuerySchema.safeParse({ days: '7', extra: '1' }).success).toBe(false);
  });

  it('results are strict', () => {
    const r = {
      id: 1,
      at: 1,
      serverId: 'abcdefgh12345678',
      trigger: 'schedule',
      ok: true,
      downloadMbps: 1,
      uploadMbps: 1,
      latencyMs: 1,
      jitterMs: 1,
      bytes: 1,
      engine: 'cloudflare',
      fallback: false,
      colo: 'VIE',
      location: null,
      error: null,
    };
    expect(speedtestResultSchema.safeParse(r).success).toBe(true);
    expect(speedtestResultSchema.safeParse({ ...r, url: 'x' }).success).toBe(false);
    expect(speedtestResultSchema.safeParse({ ...r, trigger: 'cron' }).success).toBe(false);
    expect(speedtestResultSchema.safeParse({ ...r, error: 'x'.repeat(201) }).success).toBe(false);
    expect(
      speedtestResponseSchema.safeParse({
        settings: defaultSpeedtestSettings,
        results: [r],
        summary: {
          count: 1,
          avgDownMbps: 1,
          avgUpMbps: 1,
          avgLatencyMs: 1,
          minDownMbps: 1,
          maxDownMbps: 1,
          slowShare: 1.5,
        },
        running: false,
        nextRunAt: null,
        engine: 'cloudflare',
        installing: false,
      }).success,
    ).toBe(false);
  });
});

describe('speedtest schema: Ookla', () => {
  it('settings from before the Ookla engine still parse (defaults)', () => {
    const old = {
      serverId: null,
      intervalHours: 6,
      maxMb: 100,
      maxSeconds: 10,
      minDownMbps: null,
      minUpMbps: null,
    };
    const s = speedtestSettingsSchema.parse(old);
    expect(s.engine).toBe('ookla');
    expect(s.ooklaServerId).toBeNull();
    expect(s.ookla).toEqual({ acceptedAt: null, installed: null });
  });

  it('the request can not set the acceptance or install state, and fills no defaults', () => {
    expect(speedtestSettingsRequestSchema.parse({ minDownMbps: 5 })).toEqual({ minDownMbps: 5 });
    for (const bad of [
      { ookla: { acceptedAt: 1, installed: null } },
      { acceptedAt: 1 },
      { engine: 'speedtest' },
      { ooklaServerId: '1' },
      { ooklaServerId: 0 },
      { ooklaServerId: '--server-id=1' },
    ]) {
      expect(speedtestSettingsRequestSchema.safeParse(bad).success, JSON.stringify(bad)).toBe(
        false,
      );
    }
    expect(speedtestSettingsRequestSchema.safeParse({ engine: 'cloudflare' }).success).toBe(true);
    expect(speedtestSettingsRequestSchema.safeParse({ ooklaServerId: null }).success).toBe(true);
  });

  it('install request needs both terms accepted', () => {
    expect(
      ooklaInstallRequestSchema.safeParse({ acceptLicense: true, acceptGdpr: true }).success,
    ).toBe(true);
    for (const bad of [{}, { acceptLicense: true }, { acceptLicense: true, acceptGdpr: false }]) {
      expect(ooklaInstallRequestSchema.safeParse(bad).success).toBe(false);
    }
  });

  it('Ookla only runs when wanted, accepted and installed on the chosen server', () => {
    const base = { ...defaultSpeedtestSettings, serverId: 'srv-home0001' };
    const installed = { serverId: 'srv-home0001', version: '1.2.0', at: 1 };
    expect(effectiveSpeedtestEngine(base)).toBe('cloudflare');
    expect(effectiveSpeedtestEngine({ ...base, ookla: { acceptedAt: 1, installed: null } })).toBe(
      'cloudflare',
    );
    expect(effectiveSpeedtestEngine({ ...base, ookla: { acceptedAt: null, installed } })).toBe(
      'cloudflare',
    );
    expect(effectiveSpeedtestEngine({ ...base, ookla: { acceptedAt: 1, installed } })).toBe(
      'ookla',
    );
    expect(
      effectiveSpeedtestEngine({
        ...base,
        engine: 'cloudflare',
        ookla: { acceptedAt: 1, installed },
      }),
    ).toBe('cloudflare');
    expect(
      effectiveSpeedtestEngine({
        ...base,
        serverId: 'srv-other001',
        ookla: { acceptedAt: 1, installed },
      }),
    ).toBe('cloudflare');
    expect(
      effectiveSpeedtestEngine({
        ...base,
        ookla: { acceptedAt: 1, installed: { ...installed, version: '1.0.0' } },
      }),
    ).toBe('cloudflare');
  });
});
