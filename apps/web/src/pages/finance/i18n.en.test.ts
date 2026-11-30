import { afterEach, describe, expect, it } from 'vitest';
import { resetLanguageForTests } from '../../i18n/lang.js';
import { centsToInput, monthLong, monthTitle, parseEuro } from '../../lib/finance.js';

afterEach(() => resetLanguageForTests('de'));

describe('finance texts (M42)', () => {
  it('months and amounts in English', () => {
    resetLanguageForTests('en');
    expect(monthTitle('2026-11')).toBe('Nov 2026');
    expect(monthLong('2027-01')).toBe('January 2027');
    expect(parseEuro('1,250.50')).toBe(125050);
    expect(parseEuro('8,000')).toBe(800000);
    // What the form shows comes back unchanged.
    expect(parseEuro(centsToInput(342050))).toBe(342050);
  });

  it('German stays Austrian', () => {
    resetLanguageForTests('de');
    expect(monthLong('2027-01')).toBe('Jänner 2027');
    expect(parseEuro('1.250,50')).toBe(125050);
  });
});
