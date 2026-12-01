import { describe, expect, it } from 'vitest';
import { categoryOf, SETTINGS_CATEGORIES } from './categories.js';

describe('settings categories', () => {
  it('opens the category of old anchors', () => {
    expect(categoryOf('#server')).toBe('server');
    expect(categoryOf('#updates')).toBe('server');
    expect(categoryOf('#wandmodus')).toBe('darstellung');
    expect(categoryOf('#anbindung-proxmox')).toBe('anbindungen');
    expect(categoryOf('#channel-ntfy')).toBe('meldungen');
    expect(categoryOf('#eingaenge')).toBe('zugang');
    expect(categoryOf('#ha-geraete')).toBe('anbindungen');
    expect(categoryOf('#nas')).toBe('backup');
    expect(categoryOf('#ki')).toBe('anbindungen');
    expect(categoryOf('#sprachsteuerung')).toBe('anbindungen');
  });

  it('falls back to the account', () => {
    expect(categoryOf('')).toBe('konto');
    expect(categoryOf('#gibts-nicht')).toBe('konto');
  });

  it('each anchor belongs to one category only', () => {
    const all = SETTINGS_CATEGORIES.flatMap((c) => [...c.anchors]);
    expect(new Set(all).size).toBe(all.length);
  });
});
