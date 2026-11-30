import { describe, expect, it } from 'vitest';
import { request, type Fetch } from './api.js';
import {
  controlsFor,
  isSharePrintStatus,
  isShareStatus,
  printErrorLine,
  printFileError,
  type ShareStatus,
} from './logic.js';

/** M30: friends' print jobs on the share page. */

const TOKEN = 'T'.repeat(43);

const job = {
  id: 'AAAAAAAAAAAAAAAA',
  fileName: 'Drache.3mf',
  bytes: 2048,
  state: 'pending',
  createdAt: '2026-11-29T20:00:00.000Z',
  progress: null,
  remainingMin: null,
};
const okStatus = { available: true, perWeek: 2, usedThisWeek: 1, jobs: [job] };

const game: ShareStatus['game'] = {
  name: 'welt',
  game: 'Minecraft Java',
  version: null,
  status: 'off',
  statusText: 'Gestoppt',
  address: null,
  players: null,
  whitelist: true,
  sleeping: false,
};

describe('share page: print', () => {
  it('the print tile only with the right; a status with print is accepted', () => {
    expect(controlsFor({ perms: ['print'], game }).print).toBe(true);
    expect(controlsFor({ perms: ['power'], game }).print).toBe(false);
    const s = { person: 'Lena', perms: ['print'], expiresAt: null, game, whitelistRequests: [] };
    expect(isShareStatus(s)).toBe(true);
  });

  it('guards the answer: states, ids and numbers', () => {
    expect(isSharePrintStatus(okStatus)).toBe(true);
    expect(isSharePrintStatus({ ...okStatus, jobs: [{ ...job, state: 'hacked' }] })).toBe(false);
    expect(isSharePrintStatus({ ...okStatus, jobs: [{ ...job, id: '../../x' }] })).toBe(false);
    expect(isSharePrintStatus({ ...okStatus, perWeek: '2' })).toBe(false);
  });

  it('checks the file before sending: type, name, size', () => {
    expect(printFileError({ name: 'Drache.3mf', size: 10 })).toBeNull();
    expect(printFileError({ name: 'teil.gcode', size: 10 })).toBeNull();
    expect(printFileError({ name: 'x.stl', size: 10 })).not.toBeNull();
    expect(printFileError({ name: '../x.3mf', size: 10 })).not.toBeNull();
    expect(printFileError({ name: 'x.3mf', size: 0 })).not.toBeNull();
    expect(printFileError({ name: 'x.3mf', size: 201 * 1024 * 1024 })).not.toBeNull();
  });

  it('sends the file raw as octet-stream with the token header only', async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const f: Fetch = (url, init) => {
      calls.push({ url, init });
      return Promise.resolve(new Response(JSON.stringify(okStatus), { status: 201 }));
    };
    const file = new Blob([new Uint8Array([0x50, 0x4b, 3, 4])]);
    const r = await request(
      { token: TOKEN, pin: null },
      { method: 'POST', path: '/s/api/print?name=Drache.3mf', file, guard: isSharePrintStatus },
      f,
    );
    expect(r.ok).toBe(true);
    const headers = calls[0]?.init.headers as Record<string, string>;
    expect(headers['Content-Type']).toBe('application/octet-stream');
    expect(headers.Authorization).toBe(`Share ${TOKEN}`);
    expect(calls[0]?.init.body).toBe(file);
    expect(calls[0]?.url).not.toContain(TOKEN);
  });

  it('German texts for quota and queue errors', () => {
    expect(printErrorLine({ status: 429, error: 'rate_limited' })).toContain('Kontingent');
    expect(printErrorLine({ status: 409, error: 'busy' })).toContain('Warteschlange');
    expect(printErrorLine({ status: 503, error: 'unavailable' })).toContain('keine Aufträge');
  });
});
