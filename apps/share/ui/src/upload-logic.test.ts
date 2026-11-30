import { describe, expect, it } from 'vitest';
import {
  errorCodeOf,
  errorText,
  fileProblem,
  formatBytes,
  isFinalCode,
  isGuestInfo,
  percent,
  remainingText,
  uploadTokenFromPath,
} from './upload-logic.js';

const TOKEN = 'A'.repeat(43);
const INFO = { exts: ['.3mf', '.stl'], maxBytes: 1024 * 1024 };

describe('M40 upload page logic', () => {
  it('takes the token only from /s/u/<43>', () => {
    expect(uploadTokenFromPath(`/s/u/${TOKEN}`)).toBe(TOKEN);
    expect(uploadTokenFromPath(`/s/${TOKEN}`)).toBeNull();
    expect(uploadTokenFromPath(`/s/u/${TOKEN}/x`)).toBeNull();
    expect(uploadTokenFromPath(`/s/u/${TOKEN.slice(1)}`)).toBeNull();
  });

  it('checks the file before sending', () => {
    expect(fileProblem({ name: 'teil.STL', size: 10 }, INFO)).toBeNull();
    expect(fileProblem({ name: 'tool.exe', size: 10 }, INFO)).toBe('Erlaubt sind nur .3mf, .stl.');
    expect(fileProblem({ name: 'teil.stl', size: 0 }, INFO)).toBe('Die Datei ist leer.');
    expect(fileProblem({ name: 'teil.stl', size: 2 * 1024 * 1024 }, INFO)).toBe(
      'Die Datei ist größer als 1 MB.',
    );
    expect(fileProblem({ name: `${'ü'.repeat(200)}.stl`, size: 1 }, INFO)).toBe(
      'Der Dateiname ist zu lang.',
    );
  });

  it('maps error answers to fixed German texts (unknown codes are "unavailable")', () => {
    expect(errorCodeOf({ ok: false, error: 'revoked' })).toEqual({
      code: 'revoked',
      retryAfter: null,
    });
    expect(errorCodeOf({ ok: false, error: '<script>' }).code).toBe('unavailable');
    expect(errorCodeOf(null).code).toBe('unavailable');
    expect(isFinalCode('full')).toBe(true);
    expect(isFinalCode('too_large')).toBe(false);
    expect(errorText('rate_limited', 120)).toBe('Zu viele Versuche. Bitte in 2 Min noch einmal.');
    expect(errorText('revoked')).toBe('Dieser Link wurde widerrufen.');
  });

  it('guards the info answer and formats numbers the Austrian way', () => {
    expect(
      isGuestInfo({ label: 'x', exts: ['.stl'], maxBytes: 1, expiresAt: 'x', remaining: 1 }),
    ).toBe(true);
    expect(
      isGuestInfo({ label: 'x', exts: ['stl'], maxBytes: 1, expiresAt: 'x', remaining: 1 }),
    ).toBe(false);
    expect(formatBytes(8_178_892)).toBe('7,8 MB');
    expect(remainingText(1)).toBe('noch 1 Datei');
    expect(remainingText(3)).toBe('noch 3 Dateien');
    expect(percent(50, 200)).toBe(25);
    expect(percent(5, 0)).toBe(0);
  });
});
