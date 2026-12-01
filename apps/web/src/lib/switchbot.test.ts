import { describe, expect, it } from 'vitest';
import type { SwitchbotDevice } from '@hz/shared';
import { resetLanguageForTests } from '../i18n/lang.js';
import {
  commandLabel,
  deviceStatus,
  deviceSummary,
  eventTitle,
  parseHaLocks,
} from './switchbot.js';

const base: SwitchbotDevice = {
  source: 'cloud',
  id: 'C271111EC0AB',
  name: 'Wohnungstür',
  type: 'Smart Lock Pro',
  kind: 'lock',
  online: true,
  battery: 87,
  lock: { state: 'locked', door: 'closed' },
  power: null,
  position: null,
  temperature: null,
  humidity: null,
  co2: null,
  contact: null,
  motion: null,
  watts: null,
  commands: ['lock', 'unlock'],
  guestLock: false,
  updatedAt: null,
};

describe('switchbot texts', () => {
  it('shows a lock with shape and text, not only colour', () => {
    expect(deviceSummary(base)).toBe('zugesperrt · Tür zu · Akku 87 %');
    expect(deviceStatus(base)).toBe('ok');
    expect(deviceStatus({ ...base, lock: { state: 'unlocked', door: null } })).toBe('warn');
    expect(deviceStatus({ ...base, lock: { state: 'jammed', door: null } })).toBe('crit');
    expect(deviceStatus({ ...base, online: false })).toBe('off');
  });

  it('formats sensor values the Austrian way', () => {
    const meter: SwitchbotDevice = {
      ...base,
      kind: 'sensor',
      lock: null,
      temperature: 21.4,
      humidity: 47,
      co2: 812,
      battery: null,
      commands: [],
    };
    expect(deviceSummary(meter)).toBe('21,4 °C · 47 % Luftfeuchte · CO₂ 812 ppm');
  });

  it('checks HA lock entities', () => {
    expect(parseHaLocks('lock.a, lock.b lock.a')).toEqual({
      locks: ['lock.a', 'lock.b'],
      error: null,
    });
    expect(parseHaLocks('switch.x').error).toMatch(/lock\./);
    expect(parseHaLocks('').locks).toEqual([]);
  });

  it('names who unlocked in the history', () => {
    const e = {
      id: 1,
      at: '2026-11-30T20:00:00.000Z',
      device: 'Wohnungstür',
      command: 'unlock' as const,
      reason: null,
    };
    expect(eventTitle({ ...e, kind: 'unlock', by: 'guest' })).toBe(
      'Wohnungstür aufgesperrt (Gast-Link)',
    );
    expect(eventTitle({ ...e, kind: 'unlocked_outside', by: 'outside' })).toBe(
      'Wohnungstür aufgesperrt (am Schloss oder in der App)',
    );
  });

  it('texts in English (M42)', () => {
    resetLanguageForTests('en');
    try {
      expect(deviceSummary(base)).toBe('locked · door closed · battery 87 %');
      expect(commandLabel('unlock')).toBe('Unlock');
      expect(parseHaLocks('lock.a, switch.b').error).toContain('switch.b');
    } finally {
      resetLanguageForTests('de');
    }
  });
});
