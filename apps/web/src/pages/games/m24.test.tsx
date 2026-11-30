import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import type { GameSetting, GameSettingsResponse, GameSuggestionsResponse } from '@hz/shared';
import {
  draftOf,
  gameSettingsKey,
  gameSuggestionsKey,
  groupSettings,
  parseDraft,
} from '../../lib/gameSettings.js';
import { game, template } from '../../test-fixtures.js';
import { GameSettingsTab } from './GameSettingsTab.js';
import { GameSuggestionsTab } from './GameSuggestionsTab.js';

function html(el: ReactElement, seed: (qc: QueryClient) => void = () => {}): string {
  const qc = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity } } });
  seed(qc);
  return renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <MemoryRouter>{el}</MemoryRouter>
    </QueryClientProvider>,
  ).replace(/<!-- -->/g, '');
}

const g = game({ id: 'game-0001' });

const difficulty: GameSetting = {
  key: 'difficulty',
  label: 'Schwierigkeit',
  description: 'Wie gefährlich Monster sind.',
  group: 'Welt',
  type: 'select',
  options: ['peaceful', 'easy', 'normal', 'hard'],
  optionLabels: ['Friedlich', 'Einfach', 'Normal', 'Schwer'],
  default: 'easy',
  target: { kind: 'properties', file: 'server.properties', key: 'difficulty' },
  live: { rcon: 'difficulty {value}' },
};
const distance: GameSetting = {
  key: 'view-distance',
  label: 'Sichtweite',
  description: 'Chunks pro Spieler.',
  group: 'Leistung',
  type: 'number',
  default: 10,
  min: 3,
  max: 32,
  target: { kind: 'properties', file: 'server.properties', key: 'view-distance' },
  live: 'restart',
};
const motd: GameSetting = {
  key: 'motd',
  label: 'Begrüßung (MOTD)',
  description: 'Text in der Serverliste.',
  group: 'Welt',
  type: 'text',
  default: 'Hallo',
  maxLength: 59,
  target: { kind: 'properties', file: 'server.properties', key: 'motd' },
  live: 'restart',
};

const view: GameSettingsResponse = {
  running: true,
  agentOnline: true,
  restartNeeded: true,
  settings: [
    {
      setting: difficulty,
      value: 'hard',
      source: 'file',
      liveNow: true,
      pending: false,
      unavailable: null,
    },
    {
      setting: distance,
      value: 8,
      source: 'file',
      liveNow: false,
      pending: true,
      unavailable: null,
    },
    {
      setting: motd,
      value: 'Hallo',
      source: 'file',
      liveNow: false,
      pending: false,
      unavailable: null,
    },
  ],
};

describe('settings tab (M24)', () => {
  it('generates the form with live and restart badges and the restart hint', () => {
    const out = html(<GameSettingsTab game={g} tpl={template()} />, (qc) =>
      qc.setQueryData(gameSettingsKey(g.id), view),
    );
    expect(out).toContain('Spiel-Einstellungen');
    // The template fields (RAM, version, type) are the first section of the tab.
    expect(out.indexOf('Grundeinstellungen')).toBeGreaterThan(-1);
    expect(out.indexOf('Grundeinstellungen')).toBeLessThan(out.indexOf('Spiel-Einstellungen'));
    expect(out).toContain('>Welt<');
    expect(out).toContain('>Leistung<');
    expect(out).toContain('Schwer');
    expect(out).toContain('>sofort<');
    expect(out).toContain('wartet auf Neustart');
    expect(out).toContain('Neustart nötig.');
    expect(out).toContain('Jetzt neu starten');
    // The settings form has one primary action (design rule); the basic settings use secondary.
    expect(out.match(/hz-btn-primary/g)).toHaveLength(1);
  });

  it('a restart setting shows "wirkt nach Neustart"', () => {
    const out = html(<GameSettingsTab game={g} tpl={template()} />, (qc) =>
      qc.setQueryData(gameSettingsKey(g.id), {
        ...view,
        restartNeeded: false,
        settings: [{ ...view.settings[1], pending: false }],
      }),
    );
    expect(out).toContain('wirkt nach Neustart');
    expect(out).not.toContain('Neustart nötig.');
  });

  it('drafts: injection is refused before anything is sent', () => {
    expect(parseDraft(motd, 'Hallo\nrcon.password=x').ok).toBe(false);
    expect(parseDraft(motd, 'a"b').ok).toBe(false);
    expect(parseDraft(motd, 'a;b').ok).toBe(false);
    expect(parseDraft(distance, '8')).toEqual({ ok: true, value: 8 });
    expect(parseDraft(distance, '8.5').ok).toBe(false);
    expect(parseDraft(difficulty, 'hard; op x').ok).toBe(false);
    expect(draftOf(distance, null)).toBe('10');
    expect(groupSettings(view.settings).map((x) => x.group)).toEqual(['Welt', 'Leistung']);
  });
});

describe('suggestions tab (M24)', () => {
  const data: GameSuggestionsResponse = {
    suggestions: [
      {
        id: 'sugwarnramup0001',
        source: 'rule',
        ruleId: 'game.ram.up',
        area: 'game',
        severity: 'warn',
        title: 'TPS fällt bei 6 Spielern, auf 6 GB erhöhen',
        why: 'Bei weniger als 18 TPS ruckelt das Spiel.',
        evidence: ['TPS jetzt: 14,2 bei 6 Spielern'],
        serverId: 'srv-0001',
        serverName: 'heimserver',
        target: { kind: 'game', id: 'game-0001', name: 'survival' },
        action: { type: 'game.setRam', params: { gameId: 'game-0001', memory: '6G' } },
        firstSeenAt: '2026-11-01T10:00:00.000Z',
        state: 'open',
        snoozedUntil: null,
      },
      {
        id: 'suginfosleep0001',
        source: 'rule',
        ruleId: 'game.sleep.shorter',
        area: 'game',
        severity: 'info',
        title: 'Schlaf nach 5 statt 15 Min',
        why: 'Zwischen 23:00–18:00 war in 7 Tagen nie jemand online.',
        evidence: ['Kein Spieler in 7 Tagen zwischen 23:00–18:00'],
        serverId: 'srv-0001',
        serverName: 'heimserver',
        target: { kind: 'game', id: 'game-0001', name: 'survival' },
        action: { type: 'game.setSleep', params: { gameId: 'game-0001', autoStopMinutes: 5 } },
        firstSeenAt: '2026-11-01T10:00:00.000Z',
        state: 'open',
        snoozedUntil: null,
      },
      {
        id: 'sughiddenschedule',
        source: 'rule',
        ruleId: 'game.schedule',
        area: 'game',
        severity: 'info',
        title: 'Neustart und Backup um 04:00 planen',
        why: 'Um 04:00 sind die wenigsten Spieler online.',
        evidence: ['Noch kein Zeitplan angelegt'],
        serverId: 'srv-0001',
        serverName: 'heimserver',
        target: { kind: 'game', id: 'game-0001', name: 'survival' },
        action: null,
        firstSeenAt: '2026-11-01T10:00:00.000Z',
        state: 'dismissed',
        snoozedUntil: null,
      },
    ],
    skipped: [{ rule: 'version', reason: 'Modrinth nicht erreichbar' }],
  };

  it('lists by severity with shape and text, evidence and skipped rules', () => {
    const out = html(<GameSuggestionsTab game={g} />, (qc) =>
      qc.setQueryData(gameSuggestionsKey(g.id), data),
    );
    expect(out.indexOf('TPS fällt')).toBeLessThan(out.indexOf('Schlaf nach 5'));
    expect(out).toContain('WARN');
    expect(out).toContain('INFO');
    expect(out).toContain('TPS jetzt: 14,2 bei 6 Spielern');
    expect(out).toContain('Anwenden');
    expect(out).toContain('Noch nicht geprüft: Version (Modrinth nicht erreichbar)');
    // Same row as on /suggestions; a dismissed one only counts.
    expect(out).toContain('Später');
    expect(out).not.toContain('Neustart und Backup');
    expect(out).toContain('1 ausgeblendet oder später');
  });

  it('empty list says so', () => {
    const out = html(<GameSuggestionsTab game={g} />, (qc) =>
      qc.setQueryData(gameSuggestionsKey(g.id), { suggestions: [], skipped: [] }),
    );
    expect(out).toContain('Keine Vorschläge.');
  });
});
