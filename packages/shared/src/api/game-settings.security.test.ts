import { describe, expect, it } from 'vitest';
import {
  checkSettingValue,
  gameSettingSchema,
  rconTemplateSchema,
  templateSettingsProblems,
  type GameSetting,
} from './game-settings.js';
import { gameTemplateSchema } from './games.js';

const motd: GameSetting = {
  key: 'motd',
  label: 'MOTD',
  description: 'x',
  group: 'Welt',
  type: 'text',
  default: 'Hallo',
  maxLength: 59,
  target: { kind: 'properties', file: 'server.properties', key: 'motd' },
  live: 'restart',
};
const difficulty: GameSetting = {
  key: 'difficulty',
  label: 'Schwierigkeit',
  description: 'x',
  group: 'Welt',
  type: 'select',
  options: ['peaceful', 'easy', 'normal', 'hard'],
  default: 'easy',
  target: { kind: 'properties', file: 'server.properties', key: 'difficulty' },
  live: { rcon: 'difficulty {value}' },
};
const distance: GameSetting = {
  key: 'view-distance',
  label: 'Sichtweite',
  description: 'x',
  group: 'Leistung',
  type: 'number',
  default: 10,
  min: 3,
  max: 32,
  target: { kind: 'properties', file: 'server.properties', key: 'view-distance' },
  live: 'restart',
};

describe('setting values (M24)', () => {
  it.each([
    'Hallo\nrcon.password=x',
    'a\rb',
    'say "hi"',
    "it's",
    'a;stop',
    'back\\slash',
    'a=b',
    '${x}',
    '<b>',
    'x'.repeat(60),
  ])('refuses the text %j', (v) => {
    expect(checkSettingValue(motd, v)).toBeNull();
  });

  it('accepts plain text with umlauts and §', () => {
    expect(checkSettingValue(motd, 'Grüß dich §6 bei uns: 4 Freunde!')).toBe(
      'Grüß dich §6 bei uns: 4 Freunde!',
    );
  });

  it('select and number only take listed values in range', () => {
    expect(checkSettingValue(difficulty, 'hard')).toBe('hard');
    for (const v of ['hard; op x', 'HARD', 'hard\n', 3, true]) {
      expect(checkSettingValue(difficulty, v)).toBeNull();
    }
    expect(checkSettingValue(distance, 8)).toBe(8);
    for (const v of [2, 33, 8.5, '8', Number.NaN])
      expect(checkSettingValue(distance, v)).toBeNull();
  });

  it('RCON templates are fixed words plus {value} at the end', () => {
    expect(rconTemplateSchema.safeParse('gamerule keepInventory {value}').success).toBe(true);
    for (const t of [
      'say {value}; stop',
      'op {value} x',
      '{value}',
      'kill @a {value}',
      'a\n{value}',
    ]) {
      expect(rconTemplateSchema.safeParse(t).success).toBe(false);
    }
  });

  it('a template cannot send text over RCON or write secret keys', () => {
    expect(
      gameSettingSchema.safeParse({
        ...motd,
        target: { kind: 'properties', file: 'server.properties', key: 'rcon.password' },
      }).success,
    ).toBe(false);
    const problems = templateSettingsProblems({
      rcon: { supported: true },
      fields: [{ key: 'SERVER_PASS', type: 'text' }],
      settings: [
        { ...motd, live: { rcon: 'say {value}' } },
        {
          ...motd,
          key: 'pass',
          target: { kind: 'field', field: 'SERVER_PASS' },
        },
      ],
    });
    expect(problems.join(' ')).toMatch(/never sent over RCON/);
    expect(problems.join(' ')).toMatch(/secret field/);
    expect(gameTemplateSchema.shape.settings).toBeDefined();
  });
});
