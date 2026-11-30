import { describe, expect, it } from 'vitest';
import { hmsLevel, hmsText } from './printer-hms.js';

describe('HMS texts', () => {
  it('known codes get a German text plus the raw code', () => {
    expect(hmsText('HMS_0300_0100_0001_0001')).toBe(
      'Heizbett-Temperatur nicht plausibel, Heizung prüfen (HMS_0300_0100_0001_0001)',
    );
    expect(hmsText('HMS_0C00_0300_0003_0008')).toContain('Spaghetti');
  });

  it('AMS run-out names unit and slot', () => {
    expect(hmsText('HMS_0700_2100_0002_0001')).toBe(
      'AMS A, Fach 2: Filament leer (HMS_0700_2100_0002_0001)',
    );
    expect(hmsText('HMS_0701_2300_0002_0001')).toContain('AMS B, Fach 4');
    expect(hmsText('HMS_1200_2000_0002_0001')).toContain('AMS Lite, Fach 1');
  });

  it('unknown codes fall back to module and severity, never throw', () => {
    expect(hmsText('HMS_0300_9999_0002_0001')).toBe(
      'Druckkopf/Bewegung: Störung (HMS_0300_9999_0002_0001)',
    );
    expect(hmsText('HMS_FF00_0000_0003_0000')).toBe('Drucker: Warnung (HMS_FF00_0000_0003_0000)');
    expect(hmsText('<script>')).toBe('Unbekannte Druckermeldung');
  });

  it('severity from the third group', () => {
    expect(hmsLevel('HMS_0300_0100_0001_0001')).toBe('crit');
    expect(hmsLevel('HMS_0300_0100_0002_0001')).toBe('crit');
    expect(hmsLevel('HMS_0300_0100_0003_0001')).toBe('warn');
    expect(hmsLevel('HMS_0300_0100_0004_0001')).toBe('info');
    expect(hmsLevel('HMS_0300_0100_0009_0001')).toBeNull();
    expect(hmsLevel('nope')).toBeNull();
  });
});
