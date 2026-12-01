import { describe, expect, it } from 'vitest';
import {
  createBlocked,
  createErrorLine,
  createQuotaText,
  freeRamGb,
  gameNameError,
  isFriendCreateInfo,
  QUOTA_FULL,
  suggestRamGb,
  validateCreateForm,
  type FriendCreateInfo,
} from './portal-logic.js';

/* M26b: the friend creates own game servers ("Server erstellen" on the portal). */

const info = (q: Partial<FriendCreateInfo['quota']> = {}): FriendCreateInfo => ({
  quota: { maxServers: 2, maxRamGb: 4, usedServers: 1, usedRamGb: 2, approval: 'confirm', ...q },
  templates: [
    { id: 'minecraft-java', name: 'Minecraft Java', ramGb: 4 },
    { id: 'valheim', name: 'Valheim', ramGb: 1 },
  ],
  requests: [
    {
      id: 'req_abcdefgh',
      templateName: 'Minecraft Java',
      name: 'lenas-welt',
      memoryGb: 2,
      state: 'pending',
      createdAt: '2026-11-30T10:00:00.000Z',
      reason: null,
    },
  ],
});

describe('friend create', () => {
  it('quota text with real numbers', () => {
    expect(createQuotaText(info().quota)).toBe('1 von 2 Server, 2 von 4 GB');
    expect(createQuotaText(info({ maxServers: 1 }).quota)).toBe('1 von 1 Server, 2 von 4 GB');
  });

  it('full quota: no slot or no RAM left', () => {
    expect(freeRamGb(info().quota)).toBe(2);
    expect(createBlocked(info())).toBeNull();
    expect(createBlocked(info({ maxServers: 1 }))).toBe(QUOTA_FULL);
    expect(createBlocked(info({ usedRamGb: 4 }))).toBe(QUOTA_FULL);
    expect(QUOTA_FULL).toBe('Kein Platz frei, frag den Admin.');
    expect(createErrorLine({ status: 409, error: 'busy' })).toBe(QUOTA_FULL);
  });

  it('suggests the template RAM, at most what is free', () => {
    expect(suggestRamGb(info(), 'minecraft-java')).toBe(2);
    expect(suggestRamGb(info(), 'valheim')).toBe(1);
  });

  it('validates game, name and RAM', () => {
    expect(
      validateCreateForm(info(), { templateId: 'valheim', name: 'Meine-Welt', memoryGb: '2' }),
    ).toEqual({ errors: {}, body: { templateId: 'valheim', name: 'meine-welt', memoryGb: 2 } });
    const bad = validateCreateForm(info(), { templateId: 'rust', name: '-x', memoryGb: '3' });
    expect(bad.body).toBeNull();
    expect(bad.errors).toEqual({
      templateId: 'Spiel wählen.',
      name: 'Nur a–z, 0–9 und -, 2 bis 32 Zeichen, nicht mit - am Anfang oder Ende.',
      memoryGb: 'Höchstens 2 GB frei.',
    });
    expect(
      validateCreateForm(info(), { templateId: 'valheim', name: 'ab', memoryGb: '0' }).errors
        .memoryGb,
    ).toBe('Ganze Zahl ab 1.');
  });

  it('game name rules like the core', () => {
    expect(gameNameError('')).toBe('Name eingeben.');
    expect(gameNameError('a')).not.toBeNull();
    expect(gameNameError('ab')).toBeNull();
    expect(gameNameError('a'.repeat(32))).toBeNull();
    expect(gameNameError('a'.repeat(33))).not.toBeNull();
    expect(gameNameError('welt_1')).not.toBeNull();
  });

  it('checks the answer shape', () => {
    expect(isFriendCreateInfo(info())).toBe(true);
    expect(isFriendCreateInfo({ ...info(), quota: { maxServers: 1 } })).toBe(false);
    const [r] = info().requests;
    expect(isFriendCreateInfo({ ...info(), requests: [{ ...r, state: 'done' }] })).toBe(false);
  });
});
